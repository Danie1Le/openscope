// The SCPI server over real loopback sockets (#13): framing, ordering, one Session per
// connection, the line and client limits, the idle timeout, `*OPC?` waits across connections,
// cleanup on disconnect, TCP keepalive, and garbage input. The server runs on its own I/O thread,
// as in the engine, so the TSan build checks every reply handed to it from another thread.

#include "openscope/server/scpi_server.hpp"

#include <gmock/gmock.h>
#include <gtest/gtest.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <boost/asio/io_context.hpp>
#include <boost/asio/ip/address_v6.hpp>
#include <boost/system/system_error.hpp>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <random>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "instrument_fixture.hpp"
#include "openscope/instrument.hpp"
#include "openscope/server/json_log.hpp"
#include "openscope/server/server_options.hpp"
#include "scpi_session.hpp"
#include "server_fixture.hpp"

namespace openscope {
namespace {

using namespace std::string_view_literals;
using std::chrono::milliseconds;
using test::kInputBufferOverrunReply;
using test::kNoErrorReply;
using test::kUndefinedHeaderReply;
using testing::StartsWith;

using test::Client;
using test::events_named;
using test::first_event;
using test::idn_reply;
using test::kQuiet;
using test::padded;
using test::RunningServer;
using test::server_socket;

/// The int socket option `name` at `level` of `descriptor`, or -1.
int socket_option(int descriptor, int level, int name) {
  int value = -1;
  socklen_t size = sizeof value;
  return ::getsockopt(descriptor, level, name, &value, &size) == 0 ? value : -1;
}

class ScpiServerTest : public testing::Test {
 protected:
  /// Restarts the server with `idle_timeout`.
  void restart(milliseconds idle_timeout) {
    server.reset();
    server = std::make_unique<RunningServer>(
        instrument, ServerOptions{.port = 0, .idle_timeout = idle_timeout});
  }

  [[nodiscard]] std::uint16_t port() const { return server->port(); }

  Instrument instrument;
  std::unique_ptr<RunningServer> server =
      std::make_unique<RunningServer>(instrument, ServerOptions{.port = 0});
};

TEST_F(ScpiServerTest, RepliesToAQueryWithALine) {
  Client client(port());

  EXPECT_THAT(client.query("*IDN?"), testing::Optional(StartsWith("OpenScope,OS-4,")));
}

TEST_F(ScpiServerTest, LineEndsAtNewlineWithAnOptionalCarriageReturnBeforeIt) {
  Client client(port());

  client.send("*IDN?\r\nSYST:ERR?\r\n");

  EXPECT_THAT(client.read_line(), idn_reply());
  EXPECT_EQ(client.read_line(), kNoErrorReply);  // The `\r` was not part of the line.
}

TEST_F(ScpiServerTest, LinesSplitAcrossWritesOrSharingOneRunInOrder) {
  Client client(port());

  client.send("CHAN1:OF");
  client.send("FS 0.1\nCHAN1:OFFS?\n\n\r\nCHAN1:OFFS 0.2\nCHAN1:OFFS?;");
  client.send(":SYST:ERR?\n");

  EXPECT_EQ(client.read_line(), "0.1");
  EXPECT_EQ(client.read_line(), "0.2;" + std::string(kNoErrorReply));  // Empty lines do nothing.
}

// Unlike a WebSocket message, a TCP line cannot hold a `\n`: it ends the line in a string or block
// too, and what follows is the next line.
TEST_F(ScpiServerTest, NewlineInsideAStringOrBlockEndsTheLine) {
  for (const char* data : {"\"a", "#13a"}) {
    Client client(port());

    client.send(std::string("SOUR1:FREQ ") + data + "\nCHAN1:OFFS 0.2;OFFS?\n");

    EXPECT_EQ(client.read_line(), "0.2") << data;
    EXPECT_EQ(client.query("SYST:ERR?;ERR?"),
              std::string(test::kSyntaxErrorReply) + ";" + kNoErrorReply)
        << data;
  }
}

TEST_F(ScpiServerTest, ManyPipelinedLinesAllReplyInOrder) {
  Client client(port());
  std::string lines;
  for (int i = 0; i < 1000; ++i) {
    lines += "CHAN1:OFFS " + std::to_string(i % 50) + ";OFFS?\n";
  }

  client.send(lines);

  for (int i = 0; i < 1000; ++i) {
    ASSERT_EQ(client.read_line(), std::to_string(i % 50));
  }
}

TEST_F(ScpiServerTest, EachConnectionIsItsOwnSession) {
  Client first(port());
  Client second(port());

  first.send("BOGUS\n");

  EXPECT_EQ(second.query("SYST:ERR?"), kNoErrorReply);
  EXPECT_EQ(first.query("SYST:ERR?"), kUndefinedHeaderReply);
}

TEST_F(ScpiServerTest, LineOfTheMaximumLengthRuns) {
  Client client(port());

  client.send(padded("*IDN?", Instrument::kMaxLineLength) + "\n");
  client.send(padded("*IDN?", Instrument::kMaxLineLength) + "\r\n");

  EXPECT_THAT(client.read_line(), idn_reply());
  EXPECT_THAT(client.read_line(), idn_reply());
  EXPECT_EQ(client.query("SYST:ERR?"), kNoErrorReply);
}

// An oversized line: `command` padded to `length` bytes, then `end`. Kept as views rather than the
// built std::string: g++-14 on aarch64 crashes (internal compiler error) instantiating gtest's
// parameter iterator for a std::string parameter.
struct OversizedLine {
  std::string_view command;
  std::size_t length;
  std::string_view end;
};

class OversizedLineTest : public ScpiServerTest,
                          public testing::WithParamInterface<OversizedLine> {};

// The line is rejected with -363 and runs nothing (its `*IDN?` does not reply); the connection
// carries on with the next line.
TEST_P(OversizedLineTest, IsRejectedWithInputBufferOverrunAndTheConnectionCarriesOn) {
  Client client(port());

  const auto& [command, length, end] = GetParam();
  client.send(padded(command, length) + std::string(end) + "SYST:ERR?;ERR?\n");

  EXPECT_EQ(client.read_line(), std::string(kInputBufferOverrunReply) + ";" + kNoErrorReply);
  EXPECT_EQ(client.query("CHAN1:OFFS 0.5;OFFS?"), "0.5");
}

INSTANTIATE_TEST_SUITE_P(
    Lines, OversizedLineTest,
    testing::Values(
        // One byte over.
        OversizedLine{"*IDN?", Instrument::kMaxLineLength + 1, "\n"},
        OversizedLine{"*IDN?", Instrument::kMaxLineLength + 1, "\r\n"},
        // A `\r` that is not just before the `\n` is part of the line.
        OversizedLine{"*IDN?", Instrument::kMaxLineLength, "\rX\n"},
        // Far longer than any buffer the server keeps, with a NUL and bytes over 0x7F in it.
        OversizedLine{"*IDN?\0\xff\x80"sv, std::size_t{1} << 20, "\n"}));

// HTTP or TLS sent to the SCPI port (#129).
class HttpOrTlsTest : public ScpiServerTest {
 protected:
  /// What follows when a web page submits a form: a header, then a body it chose, here lines that
  /// would set Generator 1's frequency and reply. It has no `Host:`, which would be refused itself
  /// and hide that the opening was not.
  static constexpr std::string_view kFormSubmission =
      "Content-Type: text/plain\r\n\r\nSOUR1:FREQ 4321\r\nSOUR1:FREQ?\r\n";

  /// Sends each of `opening` in its own write, the last with kFormSubmission behind it, and expects
  /// the connection closed with nothing of the form run.
  void expect_refused(const std::vector<std::string>& opening) {
    ASSERT_EQ(Client(port()).query("SOUR1:FREQ 2000;FREQ?"), "2000");
    Client browser(port());

    for (std::size_t i = 0; i + 1 < opening.size(); ++i) {
      browser.send(opening[i]);
    }
    browser.send(opening.back() + std::string(kFormSubmission));

    EXPECT_TRUE(browser.closed_by_server());
    EXPECT_EQ(Client(port()).query("SOUR1:FREQ?"), "2000");
  }
};

// What a client sends up to the end of the line that is refused, as views: see OversizedLine.
class HttpOrTlsLineTest : public HttpOrTlsTest,
                          public testing::WithParamInterface<std::string_view> {};

TEST_P(HttpOrTlsLineTest, ClosesTheConnectionAndRunsNothingAfterIt) {
  expect_refused({std::string(GetParam())});
}

INSTANTIATE_TEST_SUITE_P(Openings, HttpOrTlsLineTest,
                         testing::Values("POST / HTTP/1.1\r\n"sv, "GET /page?a=1 HTTP/1.1\n"sv,
                                         // A script may choose the method: any HTTP token.
                                         "*x-1' / HTTP/1.1\r\n"sv,
                                         // Behind an empty line, and behind SCPI.
                                         "\r\nPOST / HTTP/1.1\r\n"sv,
                                         "*IDN?\nPOST / HTTP/1.1\r\n"sv,
                                         // A header, whatever its case and white space.
                                         "Host: 127.0.0.1:5025\r\n"sv, "hOsT:\t127.0.0.1\n"sv,
                                         // The start of a TLS ClientHello.
                                         "\x16\x03\x01\x02\x00\x01\x00\x01\xFC\x03\x03\n"sv));

// The line is kept only up to the limit, so its ` HTTP/1.1` is never seen.
TEST_F(HttpOrTlsTest, ClosesTheConnectionOnARequestLineOverTheLineLimit) {
  expect_refused({"POST /" + std::string(2 * Instrument::kMaxLineLength, 'a') + " HTTP/1.1\r\n"});
}

// Only the method is kept, so its ` /` is never seen; the `Host:` header behind it is.
TEST_F(HttpOrTlsTest, ClosesTheConnectionOnAMethodOverTheLineLimit) {
  expect_refused({std::string(Instrument::kMaxLineLength + 1, 'A') + " / HTTP/1.1\r\nHost: a\r\n"});
}

TEST_F(HttpOrTlsTest, ClosesTheConnectionOnARequestLineSplitAcrossWrites) {
  expect_refused({"PO", "ST ", "/ HTTP/1.1\r\n"});
}

TEST_F(HttpOrTlsTest, IsLoggedAsARefusalOnceTheSocketIsClosed) {
  Client browser(port());
  browser.send("POST / HTTP/1.1\r\n");

  const std::vector<nlohmann::json> events = server->events_once_logged("refuse");

  const nlohmann::json refuse = first_event(events, "refuse");
  EXPECT_EQ(refuse["reason"], "HTTP or TLS");
  EXPECT_EQ(refuse["peer"], first_event(events, "connect")["peer"]);
  // The Session it had opened ends too.
  EXPECT_EQ(first_event(events, "disconnect")["reason"], "HTTP or TLS");
  EXPECT_THAT(server->events_logged_while_socket_open(), testing::IsEmpty());
}

// Lines that hold parts of HTTP or TLS but are neither: each is SCPI or an ordinary error, and the
// connection carries on.
TEST_F(HttpOrTlsTest, LinesThatOnlyResembleHttpOrTlsKeepTheConnection) {
  Client client(port());

  for (const std::string_view line :
       {R"(SOUR1:FREQ "POST / HTTP/1.1")"sv, "RUN\t\"POST / HTTP/1.1\""sv, "RUN\t'a /b'"sv,
        "SOUR1:FREQ 'Host: localhost'"sv, "Host:"sv, "Host:LEV 1"sv, "HTTP/1.1"sv,
        "SOUR1:FREQ /2"sv, "\x16*CLS"sv}) {
    client.send(line);
    EXPECT_THAT(client.query("\n*CLS;*IDN?"), idn_reply()) << line;
  }
}

TEST_F(ScpiServerTest, RefusesAConnectionBeyondTheClientLimit) {
  std::vector<std::unique_ptr<Client>> clients = test::all_admitted<Client>(port());

  Client refused(port());

  EXPECT_TRUE(refused.closed_by_server());
  for (const auto& client : clients) {
    EXPECT_THAT(client->query("*IDN?"), idn_reply());
  }
  clients.pop_back();  // Disconnecting frees a slot.
  EXPECT_THAT(test::admitted<Client>(port())->query("*IDN?"), idn_reply());
}

// Two binary messages a browser sent to a TCP port, as captured. The first has one `\n` in it. The
// second has three, and the last line they end is text by chance: `$n`.
constexpr std::string_view kBinary =
    "\x00\x64\x00\x01\x00\x50\x21\x12\xa4\x42\x4a\x6d\x5a\x38\x35\x54\x68\x54\x5a\x2f\x4d\x78"
    "\x00\x06\x00\x0a\x52\x55\x4e\x31\x78\x3a\x77\x34\x45\x6b\x00\x00\xc0\x57\x00\x04\x00\x00"
    "\x03\xe7\x80\x2a\x00\x08\x82\xaa\x77\x9d\x5f\x1a\x06\x36\x00\x25\x00\x00\x00\x24\x00\x04"
    "\x50\x00\x1e\xff\x00\x08\x00\x14\x7b\x1a\xea\x6c\x79\xaf\xfd\x74\x9f\x8d\x24\x0f\xf4\x59"
    "\xcc\x7c\xbb\x24\x15\x24\x80\x28\x00\x04\x1f\x3f\x27\x90"sv;
constexpr std::string_view kBinaryWithATextLine =
    "\x00\x64\x00\x01\x00\x50\x21\x12\xa4\x42\x49\x52\x6b\x32\x78\x45\x78\x72\x51\x46\x6a\x4a"
    "\x00\x06\x00\x0a\x52\x55\x4e\x31\x78\x3a\x75\x78\x76\x32\x00\x00\xc0\x57\x00\x04\x00\x00"
    "\x03\xe7\x80\x2a\x00\x08\xc1\x47\x24\x64\xcb\xc5\x82\xfb\x00\x25\x00\x00\x00\x24\x00\x04"
    "\x50\x00\x1e\xff\x00\x08\x00\x14\xef\xb0\x7b\x73\x20\x9a\x05\x9e\x48\x85\x6c\x7f\x54\x3a"
    "\x1f\xe9\x55\xaa\xbc\x0b\x80\x28\x00\x04\x0a\x24\x6e\x0a"sv;

// What each of the connections that hold every slot has sent: nothing, bytes that are no line,
// empty lines, or a first line that is not text.
class SlotsNotInUseTest : public ScpiServerTest,
                          public testing::WithParamInterface<std::string_view> {};

TEST_P(SlotsNotInUseTest, DoNotKeepANewClientOut) {
  const std::vector<std::unique_ptr<Client>> silent = test::all_connected(port(), GetParam());

  Client client(port());

  EXPECT_THAT(client.query("*IDN?"), idn_reply());
}

INSTANTIATE_TEST_SUITE_P(Sent, SlotsNotInUseTest,
                         testing::Values(""sv, "*IDN?"sv, "\x00\xff\x80*IDN?"sv, "\n\r\n"sv,
                                         kBinary, kBinaryWithATextLine));

TEST_F(ScpiServerTest, ATextLineAfterAFirstLineThatIsNotTextDoesNotKeepTheSlot) {
  const std::vector<std::unique_ptr<Client>> clients =
      test::all_answering(port(), kBinaryWithATextLine);

  Client ninth(port());

  EXPECT_THAT(ninth.query("*IDN?"), idn_reply());
  EXPECT_TRUE(clients.front()->closed_by_server());
}

// What each client sends before `*IDN?`: a first line of text with a SCPI error, empty lines, or a
// first line of text and then one that is not.
class SlotsInUseTest : public ScpiServerTest,
                       public testing::WithParamInterface<std::string_view> {};

TEST_P(SlotsInUseTest, AreKeptWhenANewClientConnects) {
  const std::vector<std::unique_ptr<Client>> clients = test::all_answering(port(), GetParam());

  Client ninth(port());

  EXPECT_TRUE(ninth.closed_by_server());
  EXPECT_THAT(clients.front()->query("*IDN?"), idn_reply());
}

INSTANTIATE_TEST_SUITE_P(Sent, SlotsInUseTest,
                         testing::Values("NO:SUCH:COMMAND\n"sv, "\n\r\n"sv, "*CLS\n\x01\n"sv));

TEST_F(ScpiServerTest, MakesRoomByClosingTheOldestConnectionThatHasRunNoLine) {
  const std::vector<std::unique_ptr<Client>> silent = test::all_connected(port());

  Client ninth(port());
  ASSERT_THAT(ninth.query("*IDN?"), idn_reply());
  Client tenth(port());
  ASSERT_THAT(tenth.query("*IDN?"), idn_reply());

  EXPECT_EQ(test::peers_of(events_named(server->events(), "disconnect")),
            (std::vector{silent[0]->peer(), silent[1]->peer()}));
  EXPECT_TRUE(silent[0]->closed_by_server());
  EXPECT_THAT(silent[2]->query("*IDN?"), idn_reply());
}

// The two oldest have run a line; the second still waits for its reply, and a line counts from when
// it starts.
TEST_F(ScpiServerTest, NeverClosesAConnectionThatHasRunALineToMakeRoom) {
  const std::unique_ptr<Client> used = test::admitted<Client>(port());
  Client waiting(port());
  waiting.send("SING;*OPC?\n");
  ASSERT_EQ(waiting.read_line(kQuiet), std::nullopt);
  std::vector<std::unique_ptr<Client>> silent;
  while (silent.size() < ScpiServer::kMaxClients - 2) {
    silent.push_back(std::make_unique<Client>(port()));
  }

  Client ninth(port());
  ASSERT_THAT(ninth.query("*IDN?"), idn_reply());

  EXPECT_EQ(test::peers_of(events_named(server->events(), "disconnect")),
            std::vector{silent.front()->peer()});
  EXPECT_EQ(used->query("STOP;*OPC?"), "1");  // Ends the Single the other waits on.
  EXPECT_EQ(waiting.read_line(), "1");
}

TEST_F(ScpiServerTest, LogsTheConnectionItClosesToMakeRoomBeforeTheNewClient) {
  const std::vector<std::unique_ptr<Client>> silent = test::all_connected(port());
  Client client(port());
  ASSERT_THAT(client.query("*IDN?"), idn_reply());

  const std::vector<nlohmann::json> events = server->events();

  // One `listening`, a `connect` for each, and the `disconnect` just before the last of them.
  ASSERT_EQ(events.size(), 1 + ScpiServer::kMaxClients + 2);
  const nlohmann::json& disconnect = events[events.size() - 2];
  EXPECT_EQ(disconnect["event"], "disconnect");
  EXPECT_EQ(disconnect["peer"], silent.front()->peer());
  EXPECT_EQ(disconnect["reason"], "made room for a new client");
  EXPECT_EQ(events.back()["event"], "connect");
  EXPECT_EQ(events.back()["peer"], client.peer());
  EXPECT_THAT(server->events_logged_while_socket_open(), testing::IsEmpty());
}

TEST_F(ScpiServerTest, ClosesAConnectionThatStaysIdle) {
  restart(milliseconds(100));
  Client client(port());

  EXPECT_TRUE(client.closed_by_server());
}

// A client acts on `refuse` the moment it sees it, and bytes that reach a socket the server has
// yet to close are answered with a reset instead of the close (#72).
TEST_F(ScpiServerTest, ClosesARefusedConnectionBeforeLoggingTheRefusal) {
  const std::vector<std::unique_ptr<Client>> clients = test::all_admitted<Client>(port());
  const Client refused(port());

  server->events_once_logged("refuse");

  EXPECT_THAT(server->events_logged_while_socket_open(), testing::IsEmpty());
}

// The same holds when the server ends a connection that was admitted (#72).
TEST_F(ScpiServerTest, ClosesAnIdleConnectionBeforeLoggingTheDisconnect) {
  restart(milliseconds(100));
  const Client client(port());

  server->events_once_logged("disconnect");

  EXPECT_THAT(server->events_logged_while_socket_open(), testing::IsEmpty());
}

TEST_F(ScpiServerTest, IdleTimeoutCountsFromTheLastCommandOrReply) {
  restart(milliseconds(2000));
  Client client(port());

  // Each command comes within the timeout of the last reply, but all of them span longer than it.
  for (int i = 0; i < 2; ++i) {
    std::this_thread::sleep_for(milliseconds(1200));
    EXPECT_THAT(client.query("*IDN?"), idn_reply());
  }

  EXPECT_TRUE(client.closed_by_server());
}

// A client trickling bytes that never make a line is still idle.
TEST_F(ScpiServerTest, PartialLineDoesNotCountAsACommandForTheIdleTimeout) {
  restart(milliseconds(500));
  Client client(port());

  bool closed = false;
  for (int i = 0; i < 30 && !closed; ++i) {  // Bytes for six times the timeout.
    client.send("*");
    closed = client.closed_by_server(milliseconds(100));
  }

  EXPECT_TRUE(closed);
}

// A client that sends queries and never reads the replies cannot keep its slot: once the socket
// buffers are full the reply's write stalls, and the idle timeout still closes the connection.
TEST_F(ScpiServerTest, ClosesAConnectionWhoseRepliesAreNeverRead) {
  restart(milliseconds(200));
  instrument.advance(test::kResetAutoTimeout);  // A capture, so WAV:DATA? replies ~100 KB.
  Client client(port());
  std::string queries;
  for (int i = 0; i < 500; ++i) {
    queries += "WAV:DATA?\n";
  }

  client.send(queries);

  const std::vector<nlohmann::json> events = server->events_once_logged("disconnect");
  EXPECT_EQ(first_event(events, "disconnect")["reason"], "idle timeout");
}

TEST_F(ScpiServerTest, SessionWaitingOnOpcIsNotClosedByTheIdleTimeout) {
  restart(milliseconds(100));
  Client waiting(port());
  ASSERT_EQ(waiting.query("SING;:SYST:ERR?"), kNoErrorReply);

  waiting.send("*OPC?\n");

  EXPECT_FALSE(waiting.closed_by_server(milliseconds(10 * 100)));
  instrument.advance(test::kResetAutoTimeout);  // The Single's capture completes.
  EXPECT_EQ(waiting.read_line(), "1");
  EXPECT_TRUE(waiting.closed_by_server());  // Idle again, from the reply on.
}

TEST_F(ScpiServerTest, OpcWaitHoldsOnlyItsOwnConnection) {
  Client waiting(port());
  Client other(port());
  waiting.send("SING;*OPC?\n");

  EXPECT_EQ(waiting.read_line(kQuiet), std::nullopt);
  EXPECT_THAT(other.query("*IDN?"), idn_reply());
  EXPECT_EQ(other.query("STOP;*OPC?"), "1");  // STOP ends the Single, on the other connection.
  EXPECT_EQ(waiting.read_line(), "1");
}

TEST_F(ScpiServerTest, LinesAfterAHeldLineWaitForIt) {
  Client client(port());

  client.send("SING;*OPC?\n*IDN?\n");

  EXPECT_EQ(client.read_line(kQuiet), std::nullopt);
  instrument.advance(test::kResetAutoTimeout);
  EXPECT_EQ(client.read_line(), "1");
  EXPECT_THAT(client.read_line(), idn_reply());
}

// Bytes keep arriving while a line is held; every line after it, whenever it arrives, runs once.
TEST_F(ScpiServerTest, LinesSentWhileOneIsHeldAndAfterItRunOnceInOrder) {
  Client client(port());
  Client other(port());
  client.send("SING;*OPC?\n");
  EXPECT_EQ(client.read_line(kQuiet), std::nullopt);
  client.send("CHAN1:OFFS 0.1;OFFS?\n");
  EXPECT_EQ(client.read_line(kQuiet), std::nullopt);

  EXPECT_EQ(other.query("STOP;*OPC?"), "1");

  EXPECT_EQ(client.read_line(), "1");
  EXPECT_EQ(client.read_line(), "0.1");
  EXPECT_EQ(client.query("CHAN1:OFFS 0.2;OFFS?"), "0.2");
  EXPECT_EQ(client.query("CHAN1:OFFS 0.3;OFFS?"), "0.3");
}

TEST_F(ScpiServerTest, DisconnectWhileWaitingOnOpcEndsTheSessionAndFreesItsSlot) {
  auto waiting = std::make_unique<Client>(port());
  waiting->send("SING;*OPC?\n");
  EXPECT_EQ(waiting->read_line(kQuiet), std::nullopt);

  waiting.reset();
  std::vector<std::unique_ptr<Client>> clients = test::all_admitted<Client>(port());
  instrument.advance(test::kResetAutoTimeout);  // Ends the Single the dropped line waited on.

  EXPECT_THAT(clients.back()->query("*IDN?"), idn_reply());
}

// A client host that loses power or network sends no FIN or RST, and while its line waits on
// `*OPC?` the idle timeout is off, so only TCP keepalive notices it: its probes go unanswered, the
// pending read fails and the connection closes as on a disconnect, freeing the slot. On
// loopback the client's kernel answers every probe, and making a peer go silent needs privileges
// tests do not have (a firewall rule or TCP_REPAIR), so this checks the probe settings on the
// server's end of a connection that waits.
TEST_F(ScpiServerTest, ProbesAClientThatWaitsOnOpcWithTcpKeepalive) {
  Client waiting(port());
  ASSERT_THAT(waiting.query("*IDN?"), idn_reply());  // Admitted.
  waiting.send("SING;*OPC?\n");

  const int socket = server_socket(port(), waiting.local_port());

  ASSERT_NE(socket, -1);
  // NOLINTNEXTLINE(misc-include-cleaner): <sys/socket.h> defines them in private glibc headers.
  EXPECT_EQ(socket_option(socket, SOL_SOCKET, SO_KEEPALIVE), 1);
  EXPECT_EQ(socket_option(socket, IPPROTO_TCP, TCP_KEEPIDLE), ScpiServer::kKeepAliveIdle.count());
  EXPECT_EQ(socket_option(socket, IPPROTO_TCP, TCP_KEEPINTVL),
            ScpiServer::kKeepAliveInterval.count());
  EXPECT_EQ(socket_option(socket, IPPROTO_TCP, TCP_KEEPCNT), ScpiServer::kKeepAliveProbes);
}

// A client that sends two lines which both reply (a query and the `SYST:ERR?` behind it) reads the
// second reply only after the first one's ACK when Nagle's algorithm holds it, which with the
// client's delayed ACK takes about 40 ms (#58). Timing that is too noisy for a unit test, so this
// checks the option on the server's end of the connection; test_latency.py times the effect.
TEST_F(ScpiServerTest, SendsEachReplyWithoutWaitingForAnAckWithTcpNoDelay) {
  Client client(port());
  ASSERT_THAT(client.query("*IDN?"), idn_reply());  // Admitted.

  const int socket = server_socket(port(), client.local_port());

  ASSERT_NE(socket, -1);
  EXPECT_EQ(socket_option(socket, IPPROTO_TCP, TCP_NODELAY), 1);
}

TEST_F(ScpiServerTest, StoppingTheServerEndsItsSessionsEvenWhileOneWaits) {
  Client waiting(port());
  waiting.send("SING;*OPC?\n");
  EXPECT_EQ(waiting.read_line(kQuiet), std::nullopt);

  server.reset();

  EXPECT_TRUE(waiting.closed_by_server());
  instrument.advance(test::kResetAutoTimeout);  // The dropped line's reply goes nowhere.
  test::ScpiSession session(instrument);
  EXPECT_EQ(session.send("*OPC?"), "1");
}

TEST_F(ScpiServerTest, RandomBytesNeverStopTheServer) {
  Client client(port());
  std::mt19937 random(13);
  std::uniform_int_distribution<int> byte(0, 255);
  std::string garbage(1 << 16, '\0');
  for (char& c : garbage) {
    c = static_cast<char>(byte(random));
  }

  // In writes of random sizes, so bytes also arrive while a line runs.
  std::uniform_int_distribution<std::size_t> write_size(1, 8192);
  for (std::size_t sent = 0; sent < garbage.size();) {
    const std::size_t size = std::min(write_size(random), garbage.size() - sent);
    client.send(std::string_view(garbage).substr(sent, size));
    sent += size;
  }
  client.send("\n*CLS;*IDN?\n");

  // Lines of the garbage may reply too; the *IDN? reply comes after them.
  std::optional<std::string> line = client.read_line();
  while (line && !line->starts_with("OpenScope,")) {
    line = client.read_line();
  }
  EXPECT_TRUE(line.has_value());
  EXPECT_EQ(client.query("SYST:ERR?"), kNoErrorReply);
}

TEST_F(ScpiServerTest, LogsListeningConnectsRefusalsAndDisconnectsAsJsonLines) {
  restart(milliseconds(100));
  {
    const std::vector<std::unique_ptr<Client>> clients = test::all_admitted<Client>(port());
    EXPECT_TRUE(Client(port()).closed_by_server());
    for (const auto& client : clients) {
      EXPECT_TRUE(client->closed_by_server());  // Idle timeout.
    }
  }

  // events() is posted to the I/O thread, so it runs after the closes the clients just saw and
  // sees every event: the test is deterministic.
  const std::vector<nlohmann::json> events = server->events();

  ASSERT_FALSE(events.empty());
  EXPECT_EQ(events.front()["event"], "listening");
  EXPECT_EQ(events.front()["address"], "127.0.0.1");
  EXPECT_EQ(events.front()["port"], port());
  EXPECT_EQ(events.front()["transport"], "tcp");
  const std::vector<nlohmann::json> connects = events_named(events, "connect");
  EXPECT_EQ(connects.size(), ScpiServer::kMaxClients);
  for (const nlohmann::json& connect : connects) {
    EXPECT_TRUE(connect["session"].is_number());
    EXPECT_THAT(connect["peer"].get<std::string>(), StartsWith("127.0.0.1:"));
  }
  const std::vector<nlohmann::json> disconnects = events_named(events, "disconnect");
  EXPECT_EQ(disconnects.size(), ScpiServer::kMaxClients);
  for (const nlohmann::json& disconnect : disconnects) {
    EXPECT_EQ(disconnect["reason"], "idle timeout");
  }
  EXPECT_EQ(events_named(events, "refuse").size(), 1U);
  EXPECT_EQ(first_event(events, "refuse")["reason"], "too many clients");
}

TEST_F(ScpiServerTest, LogsAnOversizedLineAndAClientDisconnect) {
  {
    Client client(port());
    client.send(padded("", Instrument::kMaxLineLength + 1) + "\n");
    EXPECT_EQ(client.query("SYST:ERR?"), kInputBufferOverrunReply);
  }

  const std::vector<nlohmann::json> events = server->events_once_logged("disconnect");

  const nlohmann::json connect = first_event(events, "connect");
  const nlohmann::json error = first_event(events, "error");
  const nlohmann::json disconnect = first_event(events, "disconnect");
  EXPECT_EQ(error["error"], "line longer than 4096 bytes");
  EXPECT_EQ(error["session"], connect["session"]);
  EXPECT_EQ(disconnect["reason"], "closed by client");
  EXPECT_EQ(disconnect["session"], connect["session"]);
  EXPECT_EQ(disconnect["peer"], connect["peer"]);
}

// An IPv6 peer is logged as `[address]:port`, so the port can be split off.
TEST(ScpiServerIpv6Test, LogsAPeerInBrackets) {
  Instrument instrument;
  std::unique_ptr<RunningServer> server;
  try {
    server =
        std::make_unique<RunningServer>(instrument, ServerOptions{.address = "::1", .port = 0});
  } catch (const boost::system::system_error& error) {
    GTEST_SKIP() << "no IPv6 loopback: " << error.what();
  }
  EXPECT_THAT(Client(server->port(), boost::asio::ip::address_v6::loopback()).query("*IDN?"),
              idn_reply());

  const nlohmann::json connect = first_event(server->events_once_logged("connect"), "connect");

  EXPECT_THAT(connect["peer"].get<std::string>(), testing::MatchesRegex(R"(\[::1\]:[0-9]+)"));
}

/// What a ScpiServer needs, for tests that only construct one.
class ScpiServerSetupTest : public testing::Test {
 protected:
  Instrument instrument;
  std::ostringstream log_text;
  JsonLog log{log_text};
  boost::asio::io_context io;
};

// Host names are not resolved: the address is taken literally.
TEST_F(ScpiServerSetupTest, RejectsAnAddressThatIsNotAnIpAddress) {
  const ServerOptions options{.address = "localhost", .port = 0};

  EXPECT_THROW(const ScpiServer server(io, instrument, options, log), boost::system::system_error);
}

TEST_F(ScpiServerSetupTest, RejectsAPortAlreadyInUse) {
  const ScpiServer first(io, instrument, {.port = 0}, log);
  const ServerOptions options{.port = first.port()};

  EXPECT_THROW(const ScpiServer second(io, instrument, options, log), boost::system::system_error);
}

}  // namespace
}  // namespace openscope

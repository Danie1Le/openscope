// The SCPI server over WebSocket (#90, ADR 0001) on real loopback sockets, driven by a Beast client
// as the web display drives it: one text message per line and one binary message per reply, the
// Origin check, the close codes for binary and oversized messages, the client limit, the idle
// timeout and the end of a Session on disconnect. What the transports share (the Session on its
// strand, the idle timer) has its own tests; these check the WebSocket framing around it.

#include <gmock/gmock.h>
#include <gtest/gtest.h>

#include <boost/asio/buffer.hpp>
#include <boost/asio/io_context.hpp>
#include <boost/asio/ip/address_v4.hpp>
#include <boost/asio/ip/tcp.hpp>
#include <boost/asio/write.hpp>
#include <boost/beast/core/flat_buffer.hpp>
#include <boost/beast/http/message_fwd.hpp>
#include <boost/beast/http/read.hpp>
#include <boost/beast/http/status.hpp>
#include <boost/beast/http/string_body.hpp>  // IWYU pragma: keep (the definition of string_body)
#include <boost/beast/http/string_body_fwd.hpp>
#include <boost/beast/websocket/rfc6455.hpp>
#include <boost/system/detail/error_code.hpp>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <format>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

#include "binary_block.hpp"
#include "eventually.hpp"
#include "instrument_fixture.hpp"
#include "openscope/instrument.hpp"
#include "openscope/server/connection.hpp"
#include "openscope/server/json_log.hpp"
#include "openscope/server/scpi_server.hpp"
#include "openscope/server/server_options.hpp"
#include "scpi_session.hpp"
#include "server_fixture.hpp"
#include "websocket_client.hpp"

namespace openscope {
namespace {

namespace http = boost::beast::http;
using boost::beast::websocket::close_code;
using std::chrono::milliseconds;
using test::Client;
using test::events_named;
using test::first_event;
using test::idn_reply;
using test::kDisplayOrigin;
using test::kInputBufferOverrunReply;
using test::kNoErrorReply;
using test::kQuiet;
using test::padded;
using test::RunningServer;
using test::session_closes;
using test::session_of;
using test::WebSocketClient;

/// A WebSocket server's options: a free loopback port, the default origins.
ServerOptions websocket_options(milliseconds idle_timeout = std::chrono::minutes(5)) {
  return {.transport = Transport::kWebSocket, .port = 0, .idle_timeout = idle_timeout};
}

/// The answer to `request`, sent as it is on a raw socket, as an HTTP response; nullopt if none
/// comes within test::kPatience.
std::optional<http::response<http::string_body>> http_answer(std::uint16_t port,
                                                             std::string_view request) {
  boost::asio::io_context io;
  boost::asio::ip::tcp::socket socket(io);
  socket.connect({boost::asio::ip::address_v4::loopback(), port});
  boost::asio::write(socket, boost::asio::buffer(request));
  boost::beast::flat_buffer buffer;
  http::response<http::string_body> response;
  bool answered = false;
  http::async_read(
      socket, buffer, response,
      [&](const boost::system::error_code& error, std::size_t /*count*/) { answered = !error; });
  test::run_for(io, socket, test::kPatience);
  return answered ? std::optional(std::move(response)) : std::nullopt;
}

/// The request that upgrades a raw connection, with the web display's origin.
std::string upgrade_request() {
  return std::format(
      "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n"
      "Origin: {}\r\n\r\n",
      kDisplayOrigin);
}

/// A WebSocket client on a raw socket that does what a browser never does: it never reads unless
/// asked, so it neither answers a close frame nor takes a reply off the wire.
class RawWebSocket {
 public:
  /// Connects to `port` and upgrades.
  explicit RawWebSocket(std::uint16_t port) : client_(port) {
    client_.send(upgrade_request());
    // The 101 answer ends at an empty line.
    for (std::optional<std::string> line = client_.read_line(); line && line != "\r";
         line = client_.read_line()) {
    }
  }

  /// Sends `payload` as one frame with `opcode` (1 text, 2 binary, 8 close), masked as a client's
  /// must be, with a mask of zeros that leaves it as it is.
  void send(std::uint8_t opcode, std::string_view payload) {
    send_frame(opcode, payload, payload.size());
  }

  /// Sends a frame whose header claims `length` bytes of payload (under 64 KiB), followed by
  /// `payload` only: a client may stop after the header.
  void send_frame(std::uint8_t opcode, std::string_view payload, std::size_t length) {
    std::string frame(1, static_cast<char>(0x80U | opcode));
    if (length < kExtendedLength) {
      frame += static_cast<char>(0x80U | length);
    } else {
      frame += static_cast<char>(0x80U | kExtendedLength);
      frame += static_cast<char>((length >> 8U) & 0xFFU);
      frame += static_cast<char>(length & 0xFFU);
    }
    frame.append(4, '\0');  // The mask.
    client_.send(frame + std::string(payload));
  }

  /// The socket underneath.
  test::Client& socket() { return client_; }

 private:
  /// The 7-bit length that says a 16-bit length follows (RFC 6455, 5.2).
  static constexpr std::size_t kExtendedLength = 126;

  test::Client client_;
};

/// The frame opcodes RawWebSocket sends.
constexpr std::uint8_t kTextFrame = 1;
constexpr std::uint8_t kBinaryFrame = 2;
constexpr std::uint8_t kCloseFrame = 8;

class WebSocketServerTest : public testing::Test {
 protected:
  /// Restarts the server with `options`.
  void restart(const ServerOptions& options) {
    server.reset();
    server = std::make_unique<RunningServer>(instrument, options);
  }

  [[nodiscard]] std::uint16_t port() const { return server->port(); }

  Instrument instrument;
  std::unique_ptr<RunningServer> server =
      std::make_unique<RunningServer>(instrument, websocket_options());
};

TEST_F(WebSocketServerTest, RepliesToALineWithOneBinaryMessage) {
  WebSocketClient client(port());
  ASSERT_TRUE(client.upgraded());

  EXPECT_THAT(client.query("*IDN?"), testing::Optional(testing::StartsWith("OpenScope,OS-4,")));
  EXPECT_TRUE(client.binary());
}

// A reply is the bytes a TCP client gets, without the `\n`: ASCII text as it is, and a float32
// block with every byte (NUL and `\n` among them) intact.
TEST_F(WebSocketServerTest, RepliesWithTheBytesTheTcpServerSendsWithoutTheNewline) {
  const RunningServer tcp(instrument, {.port = 0});
  instrument.advance(test::kResetAutoTimeout);  // A capture.
  WebSocketClient client(port());
  Client tcp_client(tcp.port());

  const std::optional<std::string> ascii = client.query("WAV:FORM ASC;DATA?");

  ASSERT_TRUE(ascii.has_value());
  EXPECT_EQ(ascii, tcp_client.query("WAV:FORM ASC;DATA?"));
  EXPECT_EQ(test::decode_float32_block(client.query("WAV:FORM REAL;DATA?").value_or("")),
            test::captured(instrument, 1).samples);
}

TEST_F(WebSocketServerTest, DropsATrailingNewlineOrCarriageReturnAndNewline) {
  WebSocketClient client(port());

  EXPECT_THAT(client.query("*IDN?\n"), idn_reply());
  EXPECT_EQ(client.query("SYST:ERR?\r\n"), kNoErrorReply);  // Neither was part of the line.
  EXPECT_EQ(client.query("SYST:ERR?"), kNoErrorReply);
}

// Only the last `\n` is a terminator: data before it is still well formed, so -104, not -102.
TEST_F(WebSocketServerTest, ATrailingNewlineIsNoPartOfTheStringOrBlockBeforeIt) {
  WebSocketClient client(port());

  for (const char* message : {"SOUR1:FREQ \"a\"\n", "SOUR1:FREQ #12ab\r\n", "SOUR1:FREQ #0ab\n"}) {
    client.send(message);
    EXPECT_EQ(client.query("SYST:ERR?;ERR?"),
              std::string(test::kDataTypeErrorReply) + ";" + kNoErrorReply)
        << message;
  }
}

TEST_F(WebSocketServerTest, AnEmptyMessageDoesNothing) {
  WebSocketClient client(port());

  client.send("");
  client.send("\n");
  client.send("\r\n");

  EXPECT_EQ(client.query("SYST:ERR?"), kNoErrorReply);  // The first message back.
}

// A message is one line: a `\n` inside it, in a string or block too, is one syntax error. Nothing
// in the message runs or replies, and the connection carries on.
TEST_F(WebSocketServerTest, NewlineAnywhereInsideAMessageIsOneSyntaxErrorAndNothingRuns) {
  for (const char* message : {
           "SOUR1:FREQ \"a\nb\"",
           "SOUR1:FREQ 'a\nb'",
           "SOUR1:FREQ #13a\nb",
           "SOUR1:FREQ #12a\n\n",  // The block's own `\n`, then the terminator.
           "SOUR1:FREQ #0a\nb",
           "CHAN1:OFFS 0.2;:SOUR1:FREQ \"a\nb\"",
           "CHAN1:OFFS 0.2;:SOUR1:FREQ #13a\nb",
           "CHAN1:OFFS 0.2\nCHAN1:OFFS 0.3",
           "CHAN1:OFFS 0.2\r\nCHAN1:OFFS 0.3\r\n",
           "*IDN?\n*IDN?",
           "\nCHAN1:OFFS 0.2",
           "CHAN1:OFFS 0.2\n\n",
           "\n\n",
       }) {
    restart(websocket_options());  // Nothing one message does reaches the next.
    WebSocketClient client(port());
    client.send("CHAN1:OFFS 0.1");

    client.send(message);

    EXPECT_EQ(client.query("SYST:ERR?;ERR?;:CHAN1:OFFS?"),
              std::string(test::kSyntaxErrorReply) + ";" + kNoErrorReply + ";0.1")
        << message;
  }
}

TEST_F(WebSocketServerTest, ALineWithoutAReplySendsNothing) {
  WebSocketClient client(port());

  client.send("*CLS");
  client.send("CHAN1:OFFS 0.1");

  EXPECT_EQ(client.query("CHAN1:OFFS?"), "0.1");  // The first message back.
}

TEST_F(WebSocketServerTest, ManyLinesSentAtOnceAllReplyInOrder) {
  WebSocketClient client(port());
  constexpr int kLines = 1000;

  for (int i = 0; i < kLines; ++i) {
    client.send("CHAN1:OFFS " + std::to_string(i % 50) + ";OFFS?");
  }

  for (int i = 0; i < kLines; ++i) {
    ASSERT_EQ(client.read_message(), std::to_string(i % 50)) << i;
  }
}

// Every client is a Session of its own, whatever its transport (ADR 0002).
TEST_F(WebSocketServerTest, EachConnectionIsItsOwnSession) {
  const RunningServer tcp(instrument, {.port = 0});
  WebSocketClient first(port());
  WebSocketClient second(port());
  Client tcp_client(tcp.port());

  first.send("BOGUS");

  EXPECT_EQ(second.query("SYST:ERR?"), kNoErrorReply);
  EXPECT_EQ(tcp_client.query("SYST:ERR?"), kNoErrorReply);
  EXPECT_EQ(first.query("SYST:ERR?"), test::kUndefinedHeaderReply);
}

TEST_F(WebSocketServerTest, MessageOfTheLongestLineAndItsTerminatorRuns) {
  WebSocketClient client(port());

  EXPECT_THAT(client.query(padded("*IDN?", Instrument::kMaxLineLength) + "\r\n"), idn_reply());
  EXPECT_EQ(client.query("SYST:ERR?"), kNoErrorReply);
}

// Within what a TCP connection keeps, a line too long is rejected as over TCP, and the connection
// carries on.
TEST_F(WebSocketServerTest, LineOverTheLimitInAMessageItKeepsIsRejectedWithInputBufferOverrun) {
  WebSocketClient client(port());

  client.send(padded("*IDN?", Instrument::kMaxLineLength + 1));
  client.send(padded("*IDN?", Instrument::kMaxLineLength + 1) + "\n");

  EXPECT_EQ(client.query("SYST:ERR?;ERR?"),
            std::string(kInputBufferOverrunReply) + ";" + kInputBufferOverrunReply);
  EXPECT_EQ(client.query("CHAN1:OFFS 0.5;OFFS?"), "0.5");
  const std::vector<nlohmann::json> events = server->events();
  EXPECT_EQ(first_event(events, "error")["error"], "line longer than 4096 bytes");
}

TEST_F(WebSocketServerTest, MessageLongerThanATcpLineClosesWith1009) {
  WebSocketClient client(port());

  client.send(padded("*IDN?", kKeptLineLength + 1));

  EXPECT_TRUE(client.closed_by_server());
  EXPECT_EQ(client.close_code(), close_code::too_big);
  const nlohmann::json disconnect = server->first_logged("disconnect");
  EXPECT_EQ(disconnect["reason"], "message longer than 4098 bytes");
}

// A binary message closes the connection and ends the Session at once, even while a line waits.
TEST_F(WebSocketServerTest, BinaryMessageClosesWith1003AndEndsTheSession) {
  WebSocketClient client(port());
  client.send("SING;*OPC?");
  EXPECT_EQ(client.read_message(kQuiet), std::nullopt);

  client.send_binary("*IDN?");

  EXPECT_TRUE(client.closed_by_server());
  EXPECT_EQ(client.close_code(), close_code::unknown_data);
  const std::vector<nlohmann::json> events = server->events_once_logged("disconnect");
  EXPECT_EQ(first_event(events, "disconnect")["reason"], "binary message");
  EXPECT_THAT(server->events_logged_while_socket_open(), testing::IsEmpty());
  EXPECT_TRUE(session_closes(instrument, session_of(first_event(events, "connect"))));
  const auto clients = test::all_admitted<WebSocketClient>(port());  // Every slot is free.
  instrument.advance(test::kResetAutoTimeout);  // Would have ended the line that waited.
  EXPECT_EQ(clients.back()->query("*OPC?"), "1");
}

// The closing handshake is bounded: a client that never answers the close frame is closed after
// the idle timeout, for the reason it was closing.
TEST_F(WebSocketServerTest, ClientThatNeverAnswersTheCloseFrameIsClosedAfterTheIdleTimeout) {
  constexpr milliseconds kIdleTimeout(2000);
  restart(websocket_options(kIdleTimeout));
  RawWebSocket client(port());

  client.send(kBinaryFrame, "*IDN?");

  // The Session ends at once, well before the socket closes.
  EXPECT_TRUE(test::session_closes(instrument, session_of(server->first_logged("connect")),
                                   kIdleTimeout / 2));
  EXPECT_TRUE(client.socket().closed_by_server());
  const nlohmann::json disconnect = server->first_logged("disconnect");
  EXPECT_EQ(disconnect["reason"], "binary message");
  EXPECT_THAT(server->events_logged_while_socket_open(), testing::IsEmpty());
}

/// A frame Beast answers by closing the WebSocket itself: `payload` after a header that claims
/// `length` bytes. Views, not std::string: see OversizedLine in scpi_server_test.cpp.
struct ClosingFrame {
  std::uint8_t opcode = kTextFrame;
  std::string_view payload;
  std::size_t length = 0;
};

class ClosingHandshakeTest : public WebSocketServerTest,
                             public testing::WithParamInterface<ClosingFrame> {};

// Beast answers these itself, with its close frame, and then waits for the client to close TCP. A
// client that never does, while one of its lines waits on `*OPC?` (the idle timer off), still has
// its Session ended and its connection closed, within WebSocketConnection::kClosingTimeout.
TEST_P(ClosingHandshakeTest, EndsTheSessionOfAClientThatNeverClosesTcp) {
  RawWebSocket client(port());
  client.send(kTextFrame, "SING;*OPC?");
  const auto& [opcode, payload, length] = GetParam();

  client.send_frame(opcode, payload, length);

  EXPECT_TRUE(session_closes(instrument, session_of(server->first_logged("connect")),
                             std::chrono::seconds(5)));
  EXPECT_EQ(server->first_logged("disconnect")["reason"], "closing handshake timed out");
  EXPECT_THAT(server->events_logged_while_socket_open(), testing::IsEmpty());
  EXPECT_TRUE(client.socket().closed_by_server());
}

INSTANTIATE_TEST_SUITE_P(
    Frames, ClosingHandshakeTest,
    testing::Values(
        ClosingFrame{.opcode = kTextFrame, .payload = "*IDN?\xff", .length = 6},  // 1007
        ClosingFrame{.opcode = kCloseFrame, .payload = "\x03\xe8", .length = 2},  // 1000
        // Only the header of a frame over the limit: 1009.
        ClosingFrame{.opcode = kTextFrame, .payload = "", .length = kKeptLineLength + 1}));

// The close frame waits behind a reply the client is not reading; the idle timeout still closes the
// connection, and the Session has ended at once.
TEST_F(WebSocketServerTest, BinaryMessageWhileAReplyIsBeingWrittenStillClosesTheConnection) {
  restart(websocket_options(milliseconds(500)));
  test::ScpiSession setup(instrument);
  setup.send("ACQ:POIN 1048576;:CHAN2:DISP OFF;:CHAN3:DISP OFF;:CHAN4:DISP OFF;:TRIG:LEV 2;POS 0");
  instrument.advance(1'048'576);  // One capture of a million points.
  ASSERT_EQ(test::captured(instrument, 1).samples.size(), 1'048'576U);
  RawWebSocket client(port());

  // Megabytes of ASCII, more than the socket buffers hold, so the write waits for the client.
  client.send(kTextFrame, "WAV:FORM ASC;DATA?;DATA?");
  ASSERT_TRUE(test::eventually([&] { return client.socket().unread() > 0; }));
  client.send(kBinaryFrame, "*IDN?");

  const std::vector<nlohmann::json> events = server->events_once_logged("disconnect");
  EXPECT_EQ(first_event(events, "disconnect")["reason"], "binary message");
  EXPECT_TRUE(session_closes(instrument, session_of(first_event(events, "connect"))));
}

// Reading goes on while a line waits on `*OPC?`, with a message queued behind it, so a client that
// goes away is seen at once and its Session ends.
TEST_F(WebSocketServerTest, DisconnectIsSeenWhileAHeldLineHasAMessageWaitingBehindIt) {
  auto client = std::make_unique<WebSocketClient>(port());
  client->send("SING;*OPC?");
  client->send("*IDN?");
  EXPECT_EQ(client->read_message(kQuiet), std::nullopt);

  client.reset();

  const std::vector<nlohmann::json> events = server->events_once_logged("disconnect");
  EXPECT_EQ(first_event(events, "disconnect")["reason"], "closed by client");
  EXPECT_TRUE(session_closes(instrument, session_of(first_event(events, "connect"))));
}

// Behind a held line, reading stops once 4 KB of lines wait, as over TCP; a disconnect after that
// is seen when the held line ends (the documented shortcut).
TEST_F(WebSocketServerTest, ReadingStopsOnceAReadAheadOfLinesWaits) {
  auto client = std::make_unique<WebSocketClient>(port());
  client->send("SING;*OPC?");
  client->send(padded("*IDN?", kReadAheadBytes / 2));
  client->send(padded("*IDN?", kReadAheadBytes / 2));
  EXPECT_EQ(client->read_message(kQuiet), std::nullopt);

  client.reset();

  std::this_thread::sleep_for(kQuiet);
  EXPECT_THAT(events_named(server->events(), "disconnect"), testing::IsEmpty());
  instrument.advance(test::kResetAutoTimeout);  // The held line ends; the lines behind it run.
  const nlohmann::json disconnect = server->first_logged("disconnect");
  EXPECT_NE(disconnect["reason"], "idle timeout");
}

// Text messages are UTF-8 (RFC 6455); one that is not is a protocol error, closed with 1007.
TEST_F(WebSocketServerTest, TextMessageThatIsNotUtf8ClosesWith1007) {
  WebSocketClient client(port());

  client.send("*IDN?\xff");

  EXPECT_TRUE(client.closed_by_server());
  EXPECT_EQ(client.close_code(), close_code::bad_payload);
}

TEST_F(WebSocketServerTest, AcceptsEachDefaultOrigin) {
  for (const std::string& origin : ServerOptions{}.allowed_origins) {
    WebSocketClient client(port(), {origin});

    EXPECT_TRUE(client.upgraded()) << origin;
    EXPECT_THAT(client.query("*IDN?"), idn_reply()) << origin;
  }
}

TEST_F(WebSocketServerTest, AcceptsOnlyTheOriginsItIsGiven) {
  restart({.transport = Transport::kWebSocket,
           .port = 0,
           .allowed_origins = {"https://scope.example", "http://[::1]:8080"}});

  EXPECT_TRUE(WebSocketClient(port(), {"https://scope.example"}).upgraded());
  EXPECT_TRUE(WebSocketClient(port(), {"http://[::1]:8080"}).upgraded());
  EXPECT_FALSE(WebSocketClient(port(), {std::string(kDisplayOrigin)}).upgraded());
}

// Origin headers that must be refused (cross-site WebSocket hijacking), as views: see
// OversizedLine in scpi_server_test.cpp for why not std::string.
class RefusedOriginTest : public WebSocketServerTest,
                          public testing::WithParamInterface<std::vector<std::string_view>> {};

TEST_P(RefusedOriginTest, IsAnswered403AndLoggedAfterTheSocketCloses) {
  const std::vector<std::string_view>& origins = GetParam();

  const WebSocketClient client(port(), {origins.begin(), origins.end()});

  EXPECT_FALSE(client.upgraded());
  EXPECT_EQ(client.response().result(), http::status::forbidden);
  EXPECT_EQ(client.response().body(), "Origin not allowed\n");
  const nlohmann::json refuse = server->first_logged("refuse");
  EXPECT_EQ(refuse["reason"], "origin not allowed");
  EXPECT_EQ(refuse["origin"],
            origins.empty() ? nlohmann::json() : nlohmann::json(std::string(origins.front())));
  EXPECT_THAT(refuse["peer"].get<std::string>(), testing::StartsWith("127.0.0.1:"));
  EXPECT_THAT(server->events_logged_while_socket_open(), testing::IsEmpty());
  EXPECT_THAT(events_named(server->events(), "connect"), testing::IsEmpty());  // No Session.
}

INSTANTIATE_TEST_SUITE_P(
    Origins, RefusedOriginTest,
    testing::Values(std::vector<std::string_view>{},  // None, as a script or another tool sends.
                    std::vector<std::string_view>{"http://evil.example"},
                    std::vector<std::string_view>{"http://localhost:5174"},
                    std::vector<std::string_view>{"https://localhost:5173"},
                    std::vector<std::string_view>{"http://localhost:5173/"},
                    std::vector<std::string_view>{"HTTP://LOCALHOST:5173"},
                    std::vector<std::string_view>{"http://localhost:5173.evil.example"},
                    std::vector<std::string_view>{"null"}, std::vector<std::string_view>{""},
                    // Two, even both allowed: which one counts would be a guess.
                    std::vector<std::string_view>{kDisplayOrigin, kDisplayOrigin}));

// Only WebSocket is served: an HTTP request that is not an upgrade gets 400 and no file, and the
// Origin check comes first.
TEST_F(WebSocketServerTest, AnswersARequestThatIsNotAnUpgradeWith400AndServesNothing) {
  const auto bad = http_answer(
      port(), std::format("GET /README.md HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: {}\r\n\r\n",
                          kDisplayOrigin));
  const auto forbidden = http_answer(port(), "GET /README.md HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");

  ASSERT_TRUE(bad.has_value());
  ASSERT_TRUE(forbidden.has_value());
  const http::response<http::string_body> none;
  EXPECT_EQ(bad.value_or(none).result(), http::status::bad_request);
  EXPECT_THAT(bad.value_or(none).body(), testing::Not(testing::HasSubstr("OpenScope")));
  EXPECT_EQ(forbidden.value_or(none).result(), http::status::forbidden);
  const std::vector<nlohmann::json> refusals =
      events_named(server->events_once_logged("refuse"), "refuse");
  EXPECT_EQ(refusals.size(), 2U);
}

// The TCP and WebSocket servers each have kMaxClients slots.
TEST_F(WebSocketServerTest, RefusesAConnectionBeyondTheClientLimit) {
  const RunningServer tcp(instrument, {.port = 0});
  std::vector<std::unique_ptr<WebSocketClient>> clients =
      test::all_admitted<WebSocketClient>(port());

  const WebSocketClient refused(port());

  EXPECT_FALSE(refused.upgraded());
  EXPECT_THAT(Client(tcp.port()).query("*IDN?"), idn_reply());
  for (const auto& client : clients) {
    EXPECT_THAT(client->query("*IDN?"), idn_reply());
  }
  EXPECT_EQ(first_event(server->events(), "refuse")["reason"], "too many clients");
  clients.pop_back();  // Disconnecting frees a slot.
  EXPECT_THAT(test::admitted<WebSocketClient>(port())->query("*IDN?"), idn_reply());
}

TEST_F(WebSocketServerTest, ConnectionsThatNeverUpgradeDoNotKeepANewClientOut) {
  const std::vector<std::unique_ptr<Client>> silent =
      test::all_connected(port(), "GET / HTTP/1.1\r\n");

  WebSocketClient client(port());

  EXPECT_THAT(client.query("*IDN?"), idn_reply());
  const std::vector<nlohmann::json> events = server->events();
  EXPECT_EQ(test::peers_of(events_named(events, "refuse")), std::vector{silent.front()->peer()});
  EXPECT_EQ(first_event(events, "refuse")["reason"], "made room for a new client");
}

// The server runs only inside `poll`, so the request and the new client are both there when it
// looks: it answers the upgrade, closes that connection for the new client, and only then sees the
// upgrade end.
TEST_F(WebSocketServerTest, AConnectionClosedAsItsUpgradeEndsOpensNoSession) {
  std::ostringstream log_text;
  JsonLog log(log_text);
  boost::asio::io_context io;
  const ScpiServer stepped(io, instrument, websocket_options(), log);
  const std::vector<std::unique_ptr<Client>> silent = test::all_connected(stepped.port());
  io.poll();
  silent.front()->send(upgrade_request());
  const Client ninth(stepped.port());

  io.poll();

  EXPECT_EQ(silent.front()->read_line(), "HTTP/1.1 101 Switching Protocols\r");
  const std::vector<nlohmann::json> events = test::parse_events(log_text.str());
  EXPECT_EQ(test::peers_of(events_named(events, "refuse")), std::vector{silent.front()->peer()});
  EXPECT_THAT(events_named(events, "connect"), testing::IsEmpty());
}

// The rule is the TCP server's: a finished upgrade is not a line.
TEST_F(WebSocketServerTest, UpgradedConnectionsThatHaveRunNoLineDoNotKeepANewClientOut) {
  std::vector<std::unique_ptr<WebSocketClient>> silent;
  while (silent.size() < ScpiServer::kMaxClients) {
    silent.push_back(std::make_unique<WebSocketClient>(port()));
    ASSERT_TRUE(silent.back()->upgraded());
  }

  WebSocketClient client(port());

  EXPECT_THAT(client.query("*IDN?"), idn_reply());
  EXPECT_TRUE(silent[0]->closed_by_server());
  EXPECT_THAT(silent[1]->query("*IDN?"), idn_reply());
  EXPECT_EQ(server->first_logged("disconnect")["reason"], "made room for a new client");
}

// Also the TCP server's rule: the first line decides, and this one is not text.
TEST_F(WebSocketServerTest, ATextLineAfterAFirstLineThatIsNotTextDoesNotKeepTheSlot) {
  std::vector<std::unique_ptr<WebSocketClient>> clients;
  while (clients.size() < ScpiServer::kMaxClients) {
    clients.push_back(std::make_unique<WebSocketClient>(port()));
    clients.back()->send("\x01");
    ASSERT_THAT(clients.back()->query("*IDN?"), idn_reply());
  }

  WebSocketClient ninth(port());

  EXPECT_THAT(ninth.query("*IDN?"), idn_reply());
  EXPECT_TRUE(clients.front()->closed_by_server());
}

TEST_F(WebSocketServerTest, ClosesAConnectionThatStaysIdle) {
  restart(websocket_options(milliseconds(100)));
  WebSocketClient client(port());
  ASSERT_TRUE(client.upgraded());

  EXPECT_TRUE(client.closed_by_server());
  const nlohmann::json disconnect = server->first_logged("disconnect");
  EXPECT_EQ(disconnect["reason"], "idle timeout");
}

// A client that connects and never finishes its upgrade request cannot keep its slot either.
TEST_F(WebSocketServerTest, ClosesAConnectionThatNeverUpgrades) {
  restart(websocket_options(milliseconds(100)));
  Client silent(port());
  silent.send("GET / HTTP/1.1\r\n");

  EXPECT_TRUE(silent.closed_by_server());
  const nlohmann::json refuse = server->first_logged("refuse");
  EXPECT_EQ(refuse["reason"], "idle timeout");
}

// While a line waits on `*OPC?` the Session is not idle; a message sent meanwhile runs after it.
TEST_F(WebSocketServerTest, LinesSentWhileOneIsHeldWaitForItAndTheIdleTimeoutWaitsToo) {
  restart(websocket_options(milliseconds(100)));
  WebSocketClient client(port());
  client.send("SING;*OPC?");
  client.send("CHAN1:OFFS 0.1;OFFS?");

  EXPECT_EQ(client.read_message(kQuiet), std::nullopt);  // Three idle timeouts.
  instrument.advance(test::kResetAutoTimeout);           // The Single's capture completes.

  EXPECT_EQ(client.read_message(), "1");
  EXPECT_EQ(client.read_message(), "0.1");
  EXPECT_TRUE(client.closed_by_server());  // Idle again, from the reply on.
}

TEST_F(WebSocketServerTest, DisconnectWhileWaitingOnOpcEndsTheSessionAndFreesItsSlot) {
  auto waiting = std::make_unique<WebSocketClient>(port());
  waiting->send("SING;*OPC?");
  EXPECT_EQ(waiting->read_message(kQuiet), std::nullopt);

  waiting.reset();
  const auto clients = test::all_admitted<WebSocketClient>(port());
  instrument.advance(test::kResetAutoTimeout);  // Ends the Single the dropped line waited on.

  EXPECT_THAT(clients.back()->query("*IDN?"), idn_reply());
  const std::vector<nlohmann::json> events = server->events();
  EXPECT_EQ(first_event(events, "disconnect")["reason"], "closed by client");
  EXPECT_TRUE(session_closes(instrument, session_of(first_event(events, "connect"))));
}

TEST_F(WebSocketServerTest, StoppingTheServerEndsItsSessionsEvenWhileOneWaits) {
  WebSocketClient waiting(port());
  waiting.send("SING;*OPC?");
  EXPECT_EQ(waiting.read_message(kQuiet), std::nullopt);

  server.reset();

  EXPECT_TRUE(waiting.closed_by_server());
  instrument.advance(test::kResetAutoTimeout);  // The dropped line's reply goes nowhere.
  test::ScpiSession session(instrument);
  EXPECT_EQ(session.send("*OPC?"), "1");
}

TEST_F(WebSocketServerTest, LogsListeningConnectAndDisconnectAsJsonLines) {
  {
    WebSocketClient client(port());
    ASSERT_THAT(client.query("*IDN?"), idn_reply());
    client.close();
  }

  const std::vector<nlohmann::json> events = server->events_once_logged("disconnect");

  ASSERT_FALSE(events.empty());
  EXPECT_EQ(events.front()["event"], "listening");
  EXPECT_EQ(events.front()["address"], "127.0.0.1");
  EXPECT_EQ(events.front()["port"], port());
  EXPECT_EQ(events.front()["transport"], "websocket");
  const nlohmann::json connect = first_event(events, "connect");
  const nlohmann::json disconnect = first_event(events, "disconnect");
  EXPECT_TRUE(connect["session"].is_number());
  EXPECT_THAT(connect["peer"].get<std::string>(), testing::StartsWith("127.0.0.1:"));
  EXPECT_EQ(disconnect["session"], connect["session"]);
  EXPECT_EQ(disconnect["peer"], connect["peer"]);
  EXPECT_EQ(disconnect["reason"], "closed by client");
}

}  // namespace
}  // namespace openscope

// The lifecycle every server transport shares (#13, #72, #90), through a stand-in transport whose
// socket is only a flag: when the idle timer runs, when replies reach the transport, and the order
// of a close (Session, socket, log).

#include "openscope/server/connection.hpp"

#include <gtest/gtest.h>

#include <algorithm>
#include <boost/asio/io_context.hpp>
#include <boost/asio/steady_timer.hpp>
#include <boost/asio/thread_pool.hpp>
#include <boost/system/detail/error_code.hpp>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "eventually.hpp"
#include "instrument_fixture.hpp"
#include "openscope/instrument.hpp"
#include "openscope/server/json_log.hpp"
#include "openscope/server/session_link.hpp"

namespace openscope {
namespace {

using std::chrono::milliseconds;

/// A transport whose socket is a flag: it records the replies it is handed and, as it closes its
/// socket, how many log lines had been written by then.
class FakeTransport final : public Connection {
 public:
  FakeTransport(const ConnectionContext& context, boost::asio::io_context& io,
                const std::ostringstream& log_text)
      : Connection(context, io.get_executor(), "127.0.0.1:4000"), log_text_(&log_text) {}

  void start() override { open_session(); }

  // The lifecycle steps a transport calls, opened up for the tests.
  using Connection::arm_idle_timer;
  using Connection::close_and_log;
  using Connection::end_session;
  using Connection::ending;
  using Connection::open_session;
  using Connection::run_line;

  std::vector<std::optional<std::string>> replies;
  /// For each close of the socket, the log lines written before it.
  std::vector<std::size_t> socket_closes;

 private:
  void handle_reply(std::optional<std::string> text) override {
    replies.push_back(std::move(text));
  }

  void close_socket() override {
    const std::string text = log_text_->str();
    socket_closes.push_back(static_cast<std::size_t>(std::ranges::count(text, '\n')));
  }

  const std::ostringstream* log_text_;
};

class ConnectionTest : public testing::Test {
 protected:
  // A closed connection's Session closes on the pool; it must be done before the Instrument goes.
  void TearDown() override { pool.join(); }

  /// A transport with `idle_timeout`.
  std::shared_ptr<FakeTransport> transport(milliseconds idle_timeout = milliseconds(60'000)) {
    context.idle_timeout = idle_timeout;
    return std::make_shared<FakeTransport>(context, io, log_text);
  }

  /// Runs the io_context, as the I/O thread does, until `done` holds; false after test::kPatience.
  bool run_until(const std::function<bool()>& done) {
    return test::eventually([&] {
      io.restart();
      io.poll();
      return done();
    });
  }

  /// Runs the io_context, as the I/O thread does, for `time`: any timer that expires meanwhile
  /// fires.
  void run_for(milliseconds time) {
    bool over = false;
    boost::asio::steady_timer until(io, time);
    until.async_wait([&](const boost::system::error_code&) { over = true; });
    io.restart();
    while (!over) {
      io.run_one();
    }
  }

  /// Every event logged, parsed.
  [[nodiscard]] std::vector<nlohmann::json> events() const {
    std::vector<nlohmann::json> parsed;
    std::istringstream lines(log_text.str());
    for (std::string line; std::getline(lines, line);) {
      parsed.push_back(nlohmann::json::parse(line));
    }
    return parsed;
  }

  /// Whether the Instrument has closed `session`: closing it again throws.
  [[nodiscard]] bool session_closed(std::uint64_t session) {
    try {
      instrument.close_session(SessionId{session});
      return false;
    } catch (const std::out_of_range&) {
      return true;
    }
  }

  // Before the Instrument, whose Sessions hold strands of it: a strand must not outlive its pool.
  boost::asio::thread_pool pool{2};
  Instrument instrument;
  boost::asio::io_context io;
  std::ostringstream log_text;
  JsonLog log{log_text};
  ConnectionContext context{.instrument = &instrument, .execution = &pool, .log = &log};
};

// The idle timer is off while the Instrument has the line, however long it holds it, and counts
// again from the reply on, which the transport then gets.
TEST_F(ConnectionTest, TheIdleTimerIsOffWhileALineRunsAndRestartsAtItsReply) {
  const auto connection = transport(milliseconds(50));
  connection->start();
  connection->arm_idle_timer();

  connection->run_line("SING;*OPC?");
  run_for(milliseconds(300));  // Six idle timeouts.

  EXPECT_FALSE(connection->closed());
  // Steps the sample clock until the Single, armed on the pool's thread, has its capture.
  ASSERT_TRUE(run_until([&] {
    instrument.advance(test::kResetAutoTimeout);
    return !connection->replies.empty();
  }));
  EXPECT_EQ(connection->replies.front(), "1");
  EXPECT_TRUE(run_until([&] { return connection->closed(); }));
  EXPECT_EQ(events().back()["reason"], "idle timeout");
}

// #72: the Session ends, then the socket closes, and only then is the event logged.
TEST_F(ConnectionTest, CloseEndsTheSessionClosesTheSocketAndThenLogsOnce) {
  const auto connection = transport();
  connection->start();

  connection->close("closed by client");
  connection->close("again");

  EXPECT_TRUE(connection->closed());
  EXPECT_EQ(connection->socket_closes, std::vector<std::size_t>{1});  // Only `connect` by then.
  const std::vector<nlohmann::json> logged = events();
  ASSERT_EQ(logged.size(), 2U);
  EXPECT_EQ(logged[1]["event"], "disconnect");
  EXPECT_EQ(logged[1]["reason"], "closed by client");
  EXPECT_EQ(logged[1]["session"], logged[0]["session"]);
  pool.join();  // The Session's close has run.
  EXPECT_TRUE(session_closed(logged[0]["session"].get<std::uint64_t>()));
}

// Before the Session is opened (a WebSocket upgrade refused), a close logs a refusal instead.
TEST_F(ConnectionTest, ACloseBeforeTheSessionLogsARefusalWithItsFields) {
  const auto connection = transport();

  connection->close_and_log("origin not allowed", {{"origin", nullptr}});

  EXPECT_EQ(connection->socket_closes, std::vector<std::size_t>{0});
  const std::vector<nlohmann::json> logged = events();
  ASSERT_EQ(logged.size(), 1U);
  EXPECT_EQ(logged[0]["event"], "refuse");
  EXPECT_EQ(logged[0]["peer"], "127.0.0.1:4000");
  EXPECT_EQ(logged[0]["reason"], "origin not allowed");
  EXPECT_TRUE(logged[0]["origin"].is_null());
}

// A WebSocket closing handshake: the Session ends at once, the socket stays open, and the reply
// of a line the Session held never reaches the transport.
TEST_F(ConnectionTest, EndSessionKeepsTheSocketOpenAndNoReplyFollows) {
  const auto connection = transport();
  connection->start();
  connection->run_line("SING;*OPC?");

  connection->end_session();
  instrument.advance(test::kResetAutoTimeout);  // Would have ended the held line.
  run_for(milliseconds(100));

  EXPECT_TRUE(connection->ending());
  EXPECT_FALSE(connection->closed());
  EXPECT_TRUE(connection->socket_closes.empty());
  EXPECT_TRUE(connection->replies.empty());
  connection->close("binary message");  // The closing handshake's end.
  EXPECT_EQ(events().back()["reason"], "binary message");
}

TEST_F(ConnectionTest, TheIdleTimerClosesWithTheReasonItWasArmedWith) {
  const auto connection = transport(milliseconds(50));
  connection->start();

  connection->arm_idle_timer("binary message");

  EXPECT_TRUE(run_until([&] { return connection->closed(); }));
  EXPECT_EQ(events().back()["reason"], "binary message");
}

}  // namespace
}  // namespace openscope

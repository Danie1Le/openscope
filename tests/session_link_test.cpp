// How every server connection reaches its Session (#13, #67, #90): lines on the Session's strand of
// the server's thread pool, replies posted back to the I/O thread, held lines carried on on that
// strand, and the end of the Session. The test thread runs the io_context, as an I/O thread.

#include "openscope/server/session_link.hpp"

#include <gmock/gmock.h>
#include <gtest/gtest.h>

#include <boost/asio/io_context.hpp>
#include <boost/asio/post.hpp>
#include <boost/asio/thread_pool.hpp>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <future>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "eventually.hpp"
#include "instrument_fixture.hpp"
#include "openscope/instrument.hpp"
#include "openscope/server/json_log.hpp"
#include "scpi_session.hpp"

namespace openscope {
namespace {

using test::kInputBufferOverrunReply;
using test::kNoErrorReply;
using testing::Optional;
using testing::StartsWith;

/// What a link handed back: each reply, and the thread each came back on.
struct Replies {
  std::vector<std::optional<std::string>> texts;
  std::vector<std::thread::id> threads;
};

class SessionLinkTest : public testing::Test {
 protected:
  /// Runs `line` on `link` and the io_context until its reply is back; nullopt for no reply.
  std::optional<std::string> execute(SessionLink& link, std::string line) {
    const std::size_t before = replies.texts.size();
    link.execute(std::move(line), record());
    run_until([&] { return replies.texts.size() > before; });
    return replies.texts.back();
  }

  /// An on_reply that records the reply and its thread.
  std::function<void(std::optional<std::string>)> record() {
    return [this](std::optional<std::string> reply) {
      replies.texts.push_back(std::move(reply));
      replies.threads.push_back(std::this_thread::get_id());
    };
  }

  /// Runs the io_context, as the I/O thread does, until `done` holds; fails the test if it does
  /// not within test::kPatience.
  void run_until(const std::function<bool()>& done) {
    EXPECT_TRUE(test::eventually([&] {
      io.restart();
      io.poll();
      return done();
    }));
  }

  /// Every event logged, parsed.
  /// Whether the Instrument had closed the Session of the first event logged: closing it again
  /// throws.
  [[nodiscard]] bool first_session_closed() {
    const auto session = SessionId{events().at(0)["session"].get<std::uint64_t>()};
    try {
      instrument.close_session(session);
      return false;
    } catch (const std::out_of_range&) {
      return true;
    }
  }

  [[nodiscard]] std::vector<nlohmann::json> events() const {
    std::vector<nlohmann::json> parsed;
    std::istringstream lines(log_text.str());
    for (std::string line; std::getline(lines, line);) {
      parsed.push_back(nlohmann::json::parse(line));
    }
    return parsed;
  }

  // Before the Instrument, whose Sessions hold strands of it: a strand must not outlive its pool.
  boost::asio::thread_pool pool{2};
  Instrument instrument;
  boost::asio::io_context io;
  std::ostringstream log_text;
  JsonLog log{log_text};
  ConnectionContext context{.instrument = &instrument,
                            .execution = &pool,
                            .log = &log,
                            .idle_timeout = std::chrono::seconds(1)};
  Replies replies;
};

TEST_F(SessionLinkTest, RunsALineInTheSessionAndGivesItsReplyOnTheIoThread) {
  SessionLink link(context, io.get_executor(), "127.0.0.1:4000");

  EXPECT_THAT(execute(link, "*IDN?"), Optional(StartsWith("OpenScope,")));
  EXPECT_EQ(replies.threads.back(), std::this_thread::get_id());
}

TEST_F(SessionLinkTest, ALineWithoutAReplyGivesNullopt) {
  SessionLink link(context, io.get_executor(), "127.0.0.1:4000");

  EXPECT_EQ(execute(link, "*CLS"), std::nullopt);
}

TEST_F(SessionLinkTest, LinesRunInTheOrderTheyAreGiven) {
  SessionLink link(context, io.get_executor(), "127.0.0.1:4000");
  constexpr std::size_t kLines = 200;

  for (std::size_t i = 0; i < kLines; ++i) {
    link.execute("CHAN1:OFFS " + std::to_string(i % 50) + ";OFFS?", record());
  }
  run_until([&] { return replies.texts.size() == kLines; });

  for (std::size_t i = 0; i < kLines; ++i) {
    ASSERT_EQ(replies.texts.at(i), std::to_string(i % 50)) << i;
  }
}

TEST_F(SessionLinkTest, EachLinkIsItsOwnSession) {
  SessionLink first(context, io.get_executor(), "127.0.0.1:4000");
  SessionLink second(context, io.get_executor(), "127.0.0.1:4001");

  execute(first, "BOGUS");

  EXPECT_EQ(execute(second, "SYST:ERR?"), kNoErrorReply);
  EXPECT_EQ(execute(first, "SYST:ERR?"), test::kUndefinedHeaderReply);
}

TEST_F(SessionLinkTest, LogsWithTheSessionAndPeerFirst) {
  const SessionLink link(context, io.get_executor(), "[::1]:4000");

  link.log("disconnect", {{"reason", "closed by client"}});

  const nlohmann::json event = events().at(0);
  EXPECT_EQ(event["event"], "disconnect");
  EXPECT_TRUE(event["session"].is_number());
  EXPECT_EQ(event["peer"], "[::1]:4000");
  EXPECT_EQ(event["reason"], "closed by client");
  EXPECT_EQ(event.size(), 5U);  // time, event, session, peer, reason
}

TEST_F(SessionLinkTest, LogsALineOverTheLimitAndTheInstrumentRejectsIt) {
  SessionLink link(context, io.get_executor(), "127.0.0.1:4000");
  link.log("connect");

  EXPECT_EQ(execute(link, test::padded("*IDN?", Instrument::kMaxLineLength + 1)), std::nullopt);

  EXPECT_EQ(execute(link, "SYST:ERR?"), kInputBufferOverrunReply);
  const std::vector<nlohmann::json> logged = events();
  ASSERT_EQ(logged.size(), 2U);
  EXPECT_EQ(logged[1]["event"], "error");
  EXPECT_EQ(logged[1]["session"], logged[0]["session"]);
  EXPECT_EQ(logged[1]["error"], "line longer than 4096 bytes");
}

TEST_F(SessionLinkTest, ALineOfTheMaximumLengthIsNotLogged) {
  SessionLink link(context, io.get_executor(), "127.0.0.1:4000");

  EXPECT_THAT(execute(link, test::padded("*IDN?", Instrument::kMaxLineLength)),
              Optional(StartsWith("OpenScope,")));

  EXPECT_THAT(events(), testing::IsEmpty());
}

// A held line is carried on by the Session's Resumer on its strand, never on the thread that ended
// the operation: with the pool's only thread busy, the line cannot end inside `advance`.
TEST_F(SessionLinkTest, AHeldLineCarriesOnOnTheSessionsStrand) {
  boost::asio::thread_pool one_thread(1);
  context.execution = &one_thread;
  SessionLink link(context, io.get_executor(), "127.0.0.1:4000");
  link.execute("SING;*OPC?;*IDN?", record());
  std::promise<void> held;  // The pool's one thread has run the line, which is now held.
  boost::asio::post(one_thread, [&] { held.set_value(); });
  held.get_future().wait();
  std::promise<void> release;
  boost::asio::post(one_thread, [busy = release.get_future().share()] { busy.wait(); });

  instrument.advance(test::kResetAutoTimeout);  // The Single's capture completes.

  io.restart();
  io.poll();
  EXPECT_THAT(replies.texts, testing::IsEmpty());
  release.set_value();
  run_until([&] { return !replies.texts.empty(); });
  EXPECT_THAT(replies.texts.at(0), Optional(StartsWith("1;OpenScope,")));
  link.end();  // Its Resumer's strand must go before the pool it runs on.
  one_thread.join();
}

// A reply already posted to the I/O thread when the client goes is dropped there, so a connection
// never handles a reply after it has closed.
TEST_F(SessionLinkTest, EndDropsAReplyAlreadyOnItsWay) {
  boost::asio::thread_pool one_thread(1);
  context.execution = &one_thread;
  SessionLink link(context, io.get_executor(), "127.0.0.1:4000");
  link.execute("*IDN?", record());
  std::promise<void> ran;  // Behind the line on the one thread: the reply has been posted.
  boost::asio::post(one_thread, [&] { ran.set_value(); });
  ran.get_future().wait();

  link.end();
  io.restart();
  io.poll();

  EXPECT_THAT(replies.texts, testing::IsEmpty());
  one_thread.join();
}

TEST_F(SessionLinkTest, ExecuteAfterEndDoesNothing) {
  SessionLink link(context, io.get_executor(), "127.0.0.1:4000");
  link.end();
  link.end();  // A second end is harmless too.

  link.execute(test::padded("*IDN?", Instrument::kMaxLineLength + 1), record());
  pool.join();
  io.restart();
  io.poll();

  EXPECT_THAT(replies.texts, testing::IsEmpty());
  EXPECT_THAT(events(), testing::IsEmpty());  // Not even the over-long line is logged.
}

// The client has gone: its held line is dropped, and what its on_reply holds (the connection) is
// let go, so nothing keeps the connection alive.
TEST_F(SessionLinkTest, EndClosesTheSessionAndDropsAHeldLine) {
  auto link = std::make_unique<SessionLink>(context, io.get_executor(), "127.0.0.1:4000");
  link->log("connect");
  const auto connection = std::make_shared<int>();
  link->execute("SING;*OPC?", [&, connection](std::optional<std::string> reply) {
    replies.texts.push_back(std::move(reply));
  });

  link->end();
  pool.join();                                  // The close has run.
  instrument.advance(test::kResetAutoTimeout);  // Would have ended the held line.
  io.restart();
  io.poll();

  EXPECT_THAT(replies.texts, testing::IsEmpty());
  EXPECT_EQ(connection.use_count(), 1);
  EXPECT_TRUE(first_session_closed());
}

}  // namespace
}  // namespace openscope

// The idle timer every server connection uses (#13, #90), on an io_context the test runs by hand.

#include "openscope/server/idle_timer.hpp"

#include <gtest/gtest.h>

#include <boost/asio/io_context.hpp>
#include <boost/asio/steady_timer.hpp>
#include <chrono>
#include <memory>
#include <thread>

namespace openscope {
namespace {

using std::chrono::milliseconds;
using std::chrono::steady_clock;

constexpr milliseconds kTimeout{50};

class IdleTimerTest : public testing::Test {
 protected:
  boost::asio::io_context io;
  IdleTimer timer{io.get_executor(), kTimeout};
  int idle = 0;
};

TEST_F(IdleTimerTest, CallsOnIdleOnceTheTimeoutHasPassed) {
  const steady_clock::time_point start = steady_clock::now();

  timer.restart([&] { ++idle; });
  io.run();

  EXPECT_EQ(idle, 1);
  EXPECT_GE(steady_clock::now() - start, kTimeout);
}

TEST_F(IdleTimerTest, RestartCountsTheTimeoutFromItselfAndReplacesTheEarlierWait) {
  const steady_clock::time_point start = steady_clock::now();
  timer.restart([&] { idle += 100; });  // Replaced, so never called.
  boost::asio::steady_timer later(io, kTimeout / 2);
  later.async_wait([&](const auto&) { timer.restart([&] { ++idle; }); });

  io.run();

  EXPECT_EQ(idle, 1);
  EXPECT_GE(steady_clock::now() - start, kTimeout / 2 + kTimeout);
}

TEST_F(IdleTimerTest, PauseStopsItUntilTheNextRestart) {
  timer.restart([&] { ++idle; });

  timer.pause();
  io.run();

  EXPECT_EQ(idle, 0);
  timer.restart([&] { ++idle; });
  io.restart();
  io.run();
  EXPECT_EQ(idle, 1);
}

TEST_F(IdleTimerTest, CancelStopsItAndDropsWhatOnIdleHolds) {
  const auto connection = std::make_shared<int>();
  timer.restart([&, connection] { ++idle; });

  timer.cancel();
  io.run();

  EXPECT_EQ(idle, 0);
  EXPECT_EQ(connection.use_count(), 1);
}

// The wait has finished, its handler queued behind another that restarts the timer: the finished
// wait is stale and must not close a connection that was just active.
TEST_F(IdleTimerTest, AWaitThatFinishedBeforeARestartDoesNotCallItsOnIdle) {
  boost::asio::steady_timer first(io, kTimeout);  // Expires just before the idle timer.
  timer.restart([&] { idle += 100; });
  first.async_wait([&](const auto&) { timer.restart([&] { ++idle; }); });
  std::this_thread::sleep_for(2 * kTimeout);  // Both have expired; neither handler has run.

  io.run();

  EXPECT_EQ(idle, 1);
}

TEST_F(IdleTimerTest, AWaitThatFinishedBeforeAPauseDoesNotCallItsOnIdle) {
  boost::asio::steady_timer first(io, kTimeout);
  timer.restart([&] { ++idle; });
  first.async_wait([&](const auto&) { timer.pause(); });
  std::this_thread::sleep_for(2 * kTimeout);

  io.run();

  EXPECT_EQ(idle, 0);
}

}  // namespace
}  // namespace openscope

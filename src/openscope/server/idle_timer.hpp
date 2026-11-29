#pragma once

#include <boost/asio/any_io_executor.hpp>
#include <boost/asio/steady_timer.hpp>
#include <chrono>
#include <functional>

namespace openscope {

/// Tells a connection when it has gone its idle timeout without a command or a reply, so it can
/// close (#13). It runs on the connection's I/O thread, and every transport uses it the same way:
/// restart it when the connection starts and at each reply, pause it while the Instrument has the
/// line (a Session waiting on `*OPC?` is never idle), and cancel it when the connection closes.
class IdleTimer {
 public:
  /// A timer on `io`, the connection's executor, that fires `timeout` after each restart.
  IdleTimer(const boost::asio::any_io_executor& io, std::chrono::milliseconds timeout)
      : timer_(io), timeout_(timeout) {}

  /// Calls `on_idle` on the I/O thread once the timeout has passed from now, unless restart,
  /// pause or cancel comes first; replaces the wait of an earlier restart. `on_idle` must keep
  /// this timer alive until it runs or is dropped: it holds the connection that owns the timer.
  void restart(std::function<void()> on_idle);

  /// Stops counting until the next restart, dropping the waiting `on_idle`.
  void pause();

  /// Stops counting for good, dropping the waiting `on_idle`: the connection has closed.
  void cancel() { timer_.cancel(); }

 private:
  boost::asio::steady_timer timer_;
  std::chrono::milliseconds timeout_;
};

}  // namespace openscope

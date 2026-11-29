#include "openscope/server/idle_timer.hpp"

#include <boost/system/detail/error_code.hpp>
#include <chrono>
#include <functional>
#include <utility>

namespace openscope {

void IdleTimer::restart(std::function<void()> on_idle) {
  timer_.expires_after(timeout_);
  timer_.async_wait([this, on_idle = std::move(on_idle)](const boost::system::error_code& error) {
    // A wait that had already finished when the expiry moved still arrives without an error;
    // the expiry, now later, tells it that it is stale.
    if (error || timer_.expiry() > std::chrono::steady_clock::now()) {
      return;
    }
    on_idle();
  });
}

void IdleTimer::pause() {
  // Out of reach, which also tells a wait that already finished that it is stale.
  timer_.expires_at(std::chrono::steady_clock::time_point::max());
}

}  // namespace openscope

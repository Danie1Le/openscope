#include "openscope/server/connection.hpp"

#include <algorithm>
#include <boost/asio/any_io_executor.hpp>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of ordered_json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

#include "openscope/scpi/ascii.hpp"
#include "openscope/server/json_log.hpp"
#include "openscope/server/session_link.hpp"

namespace openscope {

void log_refusal(JsonLog& log, std::string_view peer, std::string_view reason,
                 const nlohmann::ordered_json& fields) {
  nlohmann::ordered_json named = {{"peer", peer}, {"reason", reason}};
  named.update(fields);
  log.write("refuse", named);
}

Connection::Connection(const ConnectionContext& context, boost::asio::any_io_executor io,
                       std::string peer)
    : context_(context),
      io_(std::move(io)),
      peer_(std::move(peer)),
      idle_timer_(io_, context.idle_timeout) {}

void Connection::open_session() {
  link_ = std::make_unique<SessionLink>(context_, io_, peer_);
  link_->log("connect");
}

void Connection::arm_idle_timer(std::string reason) {
  idle_timer_.restart(
      [self = shared_from_this(), reason = std::move(reason)] { self->close(reason); });
}

void Connection::run_line(std::string line) {
  if (!first_line_is_text_ && !line.empty()) {
    first_line_is_text_ = std::ranges::all_of(line, scpi::ascii::is_text);
  }
  // A Session waiting for a reply is not idle, however long it waits.
  idle_timer_.pause();
  // The handler keeps the connection alive while the line runs, even with no I/O pending (a full
  // input buffer). A held line's handler is dropped when the Session ends.
  link_->execute(std::move(line), [self = shared_from_this()](std::optional<std::string> reply) {
    // Idle from the reply on, which also bounds a write the client never reads.
    self->arm_idle_timer();
    self->handle_reply(std::move(reply));
  });
}

void Connection::end_session() {
  if (state_ != State::kOpen) {
    return;
  }
  state_ = State::kEnding;
  if (link_) {
    link_->end();
  }
}

void Connection::close_and_log(std::string_view reason, const nlohmann::ordered_json& fields) {
  if (state_ == State::kClosed) {
    return;
  }
  end_session();
  state_ = State::kClosed;
  close_socket();
  idle_timer_.cancel();
  // Logged once the socket is closed (#72): a client or a tool that acts on the event must find
  // the connection already closed.
  if (link_) {
    nlohmann::ordered_json named = {{"reason", reason}};
    named.update(fields);
    link_->log("disconnect", named);
  } else {
    log_refusal(*context_.log, peer_, reason, fields);
  }
}

void Connection::refuse(std::string_view reason) {
  close(reason);
  log_refusal(*context_.log, peer_, reason);
}

}  // namespace openscope

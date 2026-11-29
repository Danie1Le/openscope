#include "openscope/server/websocket_connection.hpp"

#include <algorithm>
#include <boost/asio/buffer.hpp>
#include <boost/asio/error.hpp>
#include <boost/asio/ip/tcp.hpp>
#include <boost/beast/core/buffers_to_string.hpp>
#include <boost/beast/http/error.hpp>
#include <boost/beast/http/field.hpp>
#include <boost/beast/http/read.hpp>
#include <boost/beast/http/status.hpp>
#include <boost/beast/http/write.hpp>
#include <boost/beast/websocket/error.hpp>
#include <boost/beast/websocket/rfc6455.hpp>
#include <boost/system/detail/error_code.hpp>
#include <cstddef>
#include <format>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of ordered_json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

#include "openscope/server/session_link.hpp"

namespace openscope {

namespace asio = boost::asio;
namespace http = boost::beast::http;
namespace websocket = boost::beast::websocket;
using asio::ip::tcp;
using boost::system::error_code;

WebSocketConnection::WebSocketConnection(const ConnectionContext& context,
                                         const std::vector<std::string>& allowed_origins,
                                         tcp::socket socket, std::string peer)
    : context_(context),
      allowed_origins_(&allowed_origins),
      stream_(std::move(socket)),
      peer_(std::move(peer)),
      idle_timer_(stream_.get_executor(), context.idle_timeout) {}

void WebSocketConnection::start() {
  arm_idle_timer();  // A client that never finishes its upgrade request is idle too.
  http::async_read(stream_.next_layer(), buffer_, request_,
                   [self = shared_from_this()](const error_code& error, std::size_t /*count*/) {
                     self->upgrade(error);
                   });
}

void WebSocketConnection::close(std::string_view reason) {
  close_and_log(reason, nlohmann::ordered_json::object());
}

void WebSocketConnection::upgrade(const error_code& error) {
  if (error) {
    close(error == http::error::end_of_stream ? "closed by client" : error.message());
    return;
  }
  const auto& request = request_.get();
  // Exactly one, compared exactly: a browser sends one, and two could be read either way.
  const bool allowed =
      request.count(http::field::origin) == 1 &&
      std::ranges::find(*allowed_origins_, std::string_view(request[http::field::origin])) !=
          allowed_origins_->end();
  if (!allowed) {
    refuse_origin();
    return;
  }
  stream_.read_message_max(kKeptLineLength);
  stream_.binary(true);
  stream_.auto_fragment(false);  // One frame per reply, not pieces the size of Beast's buffer.
  // Answers 400 itself to a request that is not a WebSocket upgrade, and then fails.
  stream_.async_accept(request, [self = shared_from_this()](const error_code& accept_error) {
    if (accept_error) {
      self->close(accept_error.message());
      return;
    }
    self->serve();
  });
}

void WebSocketConnection::refuse_origin() {
  const auto& request = request_.get();
  const auto origin = request.find(http::field::origin);
  nlohmann::ordered_json fields = {
      {"origin", origin == request.end() ? nlohmann::ordered_json()
                                         : nlohmann::ordered_json(std::string(origin->value()))}};
  refusal_.result(http::status::forbidden);
  refusal_.version(request.version());
  refusal_.keep_alive(false);
  refusal_.set(http::field::content_type, "text/plain");
  refusal_.body() = "Origin not allowed\n";
  refusal_.prepare_payload();
  http::async_write(stream_.next_layer(), refusal_,
                    [self = shared_from_this(), fields = std::move(fields)](
                        const error_code& /*error*/, std::size_t /*count*/) {
                      self->close_and_log("origin not allowed", fields);
                    });
}

void WebSocketConnection::serve() {
  // Bytes after the upgrade request are no message: a client must wait for the upgrade's answer
  // before it sends one (RFC 6455, 4.1).
  buffer_.clear();
  link_ = std::make_unique<SessionLink>(context_, stream_.get_executor(), peer_);
  link_->log("connect");
  arm_idle_timer();
  read();
}

// Not recursion: read and take_message call each other only through a completion handler, which the
// io_context runs later on a fresh stack.
// NOLINTBEGIN(misc-no-recursion)
void WebSocketConnection::read() {
  if (reading_ || state_ != State::kOpen || waiting_bytes_ >= kReadAheadBytes) {
    return;
  }
  reading_ = true;
  stream_.async_read(
      buffer_, [self = shared_from_this()](const error_code& error, std::size_t /*count*/) {
        self->reading_ = false;
        // With a close frame, or without one as a TCP client closes.
        if (error == websocket::error::closed || error == asio::error::eof) {
          self->close("closed by client");
        } else if (error == websocket::error::message_too_big) {  // Closed with 1009 already.
          self->close(std::format("message longer than {} bytes", kKeptLineLength));
        } else if (error) {
          self->close(error.message());
        } else if (!self->stream_.got_text()) {
          self->close_with_code(websocket::close_code::unknown_data, "binary message");
        } else {
          self->take_message();
        }
      });
}

void WebSocketConnection::take_message() {
  std::string line = boost::beast::buffers_to_string(buffer_.data());
  buffer_.consume(buffer_.size());
  if (line.ends_with('\n')) {
    line.pop_back();
    if (line.ends_with('\r')) {
      line.pop_back();
    }
  }
  if (busy_) {
    waiting_bytes_ += line.size() + 1;  // An empty line counts too.
    waiting_.push_back(std::move(line));
  } else {
    run_line(std::move(line));
  }
  read();
}

// NOLINTEND(misc-no-recursion)

void WebSocketConnection::run_line(std::string line) {
  busy_ = true;
  // A Session waiting for a reply is not idle, however long it waits.
  idle_timer_.pause();
  // The handler keeps the connection alive while the line runs. A held line's handler is dropped
  // when the Session ends.
  link_->execute(std::move(line), [self = shared_from_this()](std::optional<std::string> reply) {
    self->reply(std::move(reply));
  });
}

void WebSocketConnection::reply(std::optional<std::string> text) {
  arm_idle_timer();  // Idle from the reply on, which also bounds a write the client never reads.
  if (!text) {
    next_line();
    return;
  }
  output_ = std::move(*text);
  stream_.async_write(asio::buffer(output_),
                      [self = shared_from_this()](const error_code& error, std::size_t /*count*/) {
                        if (error) {
                          self->close(error.message());
                          return;
                        }
                        self->next_line();
                      });
}

void WebSocketConnection::next_line() {
  // A write may have finished, its handler queued, just before the connection began to close.
  if (state_ != State::kOpen) {
    return;
  }
  busy_ = false;
  if (!waiting_.empty()) {
    std::string line = std::move(waiting_.front());
    waiting_.pop_front();
    waiting_bytes_ -= line.size() + 1;
    run_line(std::move(line));
  }
  read();
}

void WebSocketConnection::close_with_code(websocket::close_code code, std::string_view reason) {
  if (state_ != State::kOpen) {
    return;
  }
  state_ = State::kClosing;
  link_->end();
  // A client that never answers the close frame is closed after the idle timeout.
  idle_timer_.restart(
      [self = shared_from_this(), reason = std::string(reason)] { self->close(reason); });
  stream_.async_close(code, [self = shared_from_this(), reason = std::string(reason)](
                                const error_code& /*error*/) { self->close(reason); });
}

void WebSocketConnection::arm_idle_timer() {
  idle_timer_.restart([self = shared_from_this()] { self->close("idle timeout"); });
}

void WebSocketConnection::close_and_log(std::string_view reason,
                                        const nlohmann::ordered_json& fields) {
  if (state_ == State::kClosed) {
    return;
  }
  state_ = State::kClosed;
  if (link_) {
    link_->end();  // Unless closing with a code ended it already.
  }
  error_code ignored;
  std::ignore = stream_.next_layer().close(ignored);
  idle_timer_.cancel();
  if (link_) {
    nlohmann::ordered_json named = {{"reason", reason}};
    named.update(fields);
    link_->log("disconnect", named);
  } else {
    log_refusal(*context_.log, peer_, reason, fields);
  }
}

}  // namespace openscope

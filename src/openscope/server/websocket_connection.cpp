#include "openscope/server/websocket_connection.hpp"

#include <algorithm>
#include <boost/asio/buffer.hpp>
#include <boost/asio/error.hpp>
#include <boost/asio/ip/tcp.hpp>
#include <boost/beast/core/buffers_to_string.hpp>
#include <boost/beast/core/error.hpp>
#include <boost/beast/http/error.hpp>
#include <boost/beast/http/field.hpp>
#include <boost/beast/http/read.hpp>
#include <boost/beast/http/status.hpp>
#include <boost/beast/http/write.hpp>
#include <boost/beast/websocket/error.hpp>
#include <boost/beast/websocket/rfc6455.hpp>
#include <boost/beast/websocket/stream_base.hpp>
#include <boost/system/detail/error_code.hpp>
#include <cstddef>
#include <format>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of ordered_json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

#include "openscope/server/connection.hpp"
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
    : Connection(context, socket.get_executor(), std::move(peer)),
      allowed_origins_(&allowed_origins),
      stream_(std::move(socket)) {}

void WebSocketConnection::start() {
  arm_idle_timer();  // A client that never finishes its upgrade request is idle too.
  http::async_read(stream_.next_layer(), buffer_, request_,
                   [self = shared_as<WebSocketConnection>()](
                       const error_code& error, std::size_t /*count*/) { self->upgrade(error); });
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
  // Beast closes a WebSocket itself on a protocol error (1007, 1009, ...) and answers a client's
  // close frame, then waits for the client to close TCP before the read ends. Nothing else bounds
  // that wait while a line is held (the idle timer is off), so a client that never closes TCP
  // would keep its Session forever; Beast's own handshake timeout bounds it. It also bounds the
  // opening handshake's answer, which a client that sent the upgrade takes at once.
  stream_.set_option(websocket::stream_base::timeout{.handshake_timeout = kClosingTimeout,
                                                     .idle_timeout = websocket::stream_base::none(),
                                                     .keep_alive_pings = false});
  stream_.binary(true);
  stream_.auto_fragment(false);  // One frame per reply, not pieces the size of Beast's buffer.
  // Answers 400 itself to a request that is not a WebSocket upgrade, and then fails.
  stream_.async_accept(request,
                       [self = shared_as<WebSocketConnection>()](const error_code& accept_error) {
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
                    [self = shared_as<WebSocketConnection>(), fields = std::move(fields)](
                        const error_code& /*error*/, std::size_t /*count*/) {
                      self->close_and_log("origin not allowed", fields);
                    });
}

void WebSocketConnection::serve() {
  // The upgrade may have finished, its handler queued, just before the connection was closed.
  if (ending()) {
    return;
  }
  // Bytes after the upgrade request are no message: a client must wait for the upgrade's answer
  // before it sends one (RFC 6455, 4.1).
  buffer_.clear();
  open_session();
  arm_idle_timer();
  read();
}

// Not recursion: read and take_message call each other only through a completion handler, which the
// io_context runs later on a fresh stack.
// NOLINTBEGIN(misc-no-recursion)
void WebSocketConnection::read() {
  if (reading_ || ending() || waiting_bytes_ >= kReadAheadBytes) {
    return;
  }
  reading_ = true;
  stream_.async_read(buffer_, [self = shared_as<WebSocketConnection>()](const error_code& error,
                                                                        std::size_t /*count*/) {
    self->reading_ = false;
    // With a close frame, or without one as a TCP client closes.
    if (error == websocket::error::closed || error == asio::error::eof) {
      self->close("closed by client");
    } else if (error == websocket::error::message_too_big) {  // Closed with 1009 already.
      self->close(std::format("message longer than {} bytes", kKeptLineLength));
    } else if (error == boost::beast::error::timeout ||
               (error == asio::error::bad_descriptor && !self->stream_.is_open())) {
      // kClosingTimeout passed: Beast closed the socket under its teardown, and the read ends
      // with that error, not the one that started the close (which Beast does not keep).
      self->close("closing handshake timed out");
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
    start_line(std::move(line));
  }
  read();
}

// NOLINTEND(misc-no-recursion)

void WebSocketConnection::start_line(std::string line) {
  busy_ = true;
  run_line(std::move(line));
}

void WebSocketConnection::handle_reply(std::optional<std::string> text) {
  if (!text) {
    next_line();
    return;
  }
  output_ = std::move(*text);
  stream_.async_write(asio::buffer(output_), [self = shared_as<WebSocketConnection>()](
                                                 const error_code& error, std::size_t /*count*/) {
    if (error) {
      self->close(error.message());
      return;
    }
    self->next_line();
  });
}

void WebSocketConnection::next_line() {
  // A write may have finished, its handler queued, just before the connection began to close.
  if (ending()) {
    return;
  }
  busy_ = false;
  if (!waiting_.empty()) {
    std::string line = std::move(waiting_.front());
    waiting_.pop_front();
    waiting_bytes_ -= line.size() + 1;
    start_line(std::move(line));
  }
  read();
}

void WebSocketConnection::close_with_code(websocket::close_code code, std::string_view reason) {
  if (ending()) {
    return;
  }
  end_session();
  // Beast bounds the closing handshake by kClosingTimeout once it starts; this also bounds a close
  // frame that waits behind a write the client is not reading.
  arm_idle_timer(std::string(reason));
  stream_.async_close(code, [self = shared_as<WebSocketConnection>(), reason = std::string(reason)](
                                const error_code& /*error*/) { self->close(reason); });
}

void WebSocketConnection::close_socket() {
  error_code ignored;
  std::ignore = stream_.next_layer().close(ignored);
}

}  // namespace openscope

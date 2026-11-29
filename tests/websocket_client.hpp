#pragma once

// A WebSocket client like the web display's (#90), on Boost.Beast, with a deadline on every wait:
// for the WebSocket server tests and the engine tests.

#include <boost/asio/buffer.hpp>
#include <boost/asio/io_context.hpp>
#include <boost/asio/ip/address_v4.hpp>
#include <boost/asio/ip/tcp.hpp>
#include <boost/beast/core/buffers_to_string.hpp>
#include <boost/beast/core/flat_buffer.hpp>
#include <boost/beast/http/field.hpp>
#include <boost/beast/websocket/rfc6455.hpp>
#include <boost/beast/websocket/stream.hpp>
#include <boost/beast/websocket/stream_base.hpp>
#include <boost/system/detail/error_code.hpp>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "eventually.hpp"

namespace openscope::test {

/// The web display's dev-server origin, which a WebSocket server allows by default.
inline constexpr std::string_view kDisplayOrigin = "http://localhost:5173";

/// A WebSocket client that sends each line as a text message, as the web display does. Every wait
/// has a deadline; a read that times out stays pending, so the next read picks up where it left
/// off (cancelling a Beast WebSocket read would fail the stream).
class WebSocketClient {
 public:
  /// Connects to `port` and asks to upgrade, sending one `Origin` header per entry of `origins`
  /// (none when it is empty). `upgraded()` says whether the server accepted; `response()` holds
  /// its answer either way.
  explicit WebSocketClient(std::uint16_t port,
                           std::vector<std::string> origins = {std::string(kDisplayOrigin)}) {
    stream_.next_layer().connect({boost::asio::ip::address_v4::loopback(), port});
    stream_.set_option(boost::beast::websocket::stream_base::decorator(
        [origins = std::move(origins)](boost::beast::websocket::request_type& request) {
          for (const std::string& origin : origins) {
            request.insert(boost::beast::http::field::origin, origin);
          }
        }));
    stream_.async_handshake(response_, "127.0.0.1", "/",
                            [this](const boost::system::error_code& error) {
                              upgraded_ = !error;
                              closed_ = static_cast<bool>(error);
                            });
    run(kPatience);
  }

  /// Whether the server accepted the upgrade.
  [[nodiscard]] bool upgraded() const { return upgraded_; }

  /// The server's answer to the upgrade request: 101, or why it refused.
  [[nodiscard]] const boost::beast::websocket::response_type& response() const { return response_; }

  /// Sends `text` as one text message.
  void send(std::string_view text) {
    stream_.text(true);
    stream_.write(boost::asio::buffer(text));
  }

  /// Sends `bytes` as one binary message.
  void send_binary(std::string_view bytes) {
    stream_.binary(true);
    stream_.write(boost::asio::buffer(bytes));
  }

  /// The next message; nullopt when none arrives within `patience` or the server has closed the
  /// connection.
  std::optional<std::string> read_message(std::chrono::milliseconds patience = kPatience) {
    if (!reading_ && !closed_) {
      reading_ = true;
      stream_.async_read(buffer_, [this](const boost::system::error_code& error, std::size_t) {
        reading_ = false;
        if (error) {
          closed_ = true;
          return;
        }
        binary_ = stream_.got_binary();
        message_ = boost::beast::buffers_to_string(buffer_.data());
        buffer_.consume(buffer_.size());
      });
    }
    run(patience);
    return std::exchange(message_, std::nullopt);
  }

  /// Whether the last message read was binary.
  [[nodiscard]] bool binary() const { return binary_; }

  /// Sends `line` as a text message and returns the reply; nullopt if the upgrade failed.
  std::optional<std::string> query(std::string_view line) {
    if (!upgraded_) {
      return std::nullopt;
    }
    send(line);
    return read_message();
  }

  /// Whether the server closes the connection within `patience`; messages before that are
  /// skipped.
  bool closed_by_server(std::chrono::milliseconds patience = kPatience) {
    while (!closed_ && read_message(patience)) {
    }
    return closed_;
  }

  /// The close code the server sent with its close frame, once closed: 1005 (no status) if none.
  [[nodiscard]] boost::beast::websocket::close_code close_code() const {
    return static_cast<boost::beast::websocket::close_code>(stream_.reason().code);
  }

  /// Closes the WebSocket normally, waiting for the server's close frame.
  void close() {
    stream_.async_close(boost::beast::websocket::close_code::normal,
                        [this](const boost::system::error_code&) { closed_ = true; });
    run(kPatience);
  }

 private:
  /// Runs the client's work until it is done or `patience` passes.
  void run(std::chrono::milliseconds patience) {
    io_.restart();
    io_.run_for(patience);
  }

  boost::asio::io_context io_;
  boost::beast::websocket::stream<boost::asio::ip::tcp::socket> stream_{io_};
  boost::beast::websocket::response_type response_;
  boost::beast::flat_buffer buffer_;
  std::optional<std::string> message_;
  bool upgraded_ = false;
  bool reading_ = false;
  bool binary_ = false;
  bool closed_ = false;
};

}  // namespace openscope::test

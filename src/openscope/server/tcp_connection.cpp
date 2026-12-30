#include "openscope/server/tcp_connection.hpp"

#include <algorithm>
#include <array>
#include <boost/asio/buffer.hpp>
#include <boost/asio/error.hpp>
#include <boost/asio/ip/tcp.hpp>
#include <boost/asio/write.hpp>
#include <boost/system/detail/error_code.hpp>
#include <cstddef>
#include <optional>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>

#include "openscope/server/connection.hpp"
#include "openscope/server/session_link.hpp"

namespace openscope {

namespace asio = boost::asio;
using asio::ip::tcp;
using boost::system::error_code;

namespace {

/// What ends every reply.
constexpr std::string_view kNewline = "\n";

/// Whether `line` is the request line of an HTTP request, which a web page can have a browser send
/// to this port (#129): `<method> /<path> HTTP/1.1`, a method being any characters but white space
/// and `:`. The version is not looked at, since a long path pushes it past where a line is cut.
/// Never true of valid SCPI: the first white space ends the header, and no parameter starts with
/// `/`; a string that holds ` /` only comes after that white space.
bool is_http_request_line(std::string_view line) {
  const auto ends_method = [](char c) { return static_cast<unsigned char>(c) <= ' ' || c == ':'; };
  return std::string_view(std::ranges::find_if(line, ends_method), line.end()).starts_with(" /");
}

}  // namespace

TcpConnection::TcpConnection(const ConnectionContext& context, tcp::socket socket, std::string peer)
    : Connection(context, socket.get_executor(), std::move(peer)), socket_(std::move(socket)) {}

void TcpConnection::start() {
  open_session();
  arm_idle_timer();
  read();
}

void TcpConnection::read() {
  if (reading_ || ending() || received_.size() >= chunk_.size()) {
    return;
  }
  reading_ = true;
  // Into chunk_, which nothing else touches while the read is pending, then onto received_.
  socket_.async_read_some(asio::buffer(chunk_), [self = shared_as<TcpConnection>()](
                                                    const error_code& error, std::size_t count) {
    self->reading_ = false;
    if (error) {
      self->close(error == asio::error::eof ? "closed by client" : error.message());
      return;
    }
    self->received_.append(self->chunk_.data(), count);
    self->run_next_line();
  });
}

void TcpConnection::run_next_line() {
  if (stage_ != Stage::kAssembling || ending()) {
    read();
    return;
  }
  const std::size_t newline = received_.find('\n');
  const std::size_t taken = std::min(newline, received_.size());
  line_.append(received_, 0, std::min(taken, kKeptLineLength - line_.size()));
  received_.erase(0, newline == std::string::npos ? taken : taken + 1);
  if (newline != std::string::npos) {
    if (line_.ends_with('\r')) {
      line_.pop_back();
    }
    if (is_http_request_line(line_)) {
      refuse("HTTP request");
      return;
    }
    stage_ = Stage::kExecuting;
    run_line(std::exchange(line_, {}));
  }
  read();
}

void TcpConnection::handle_reply(std::optional<std::string> text) {
  if (!text) {
    stage_ = Stage::kAssembling;
    run_next_line();
    return;
  }
  output_ = std::move(*text);
  stage_ = Stage::kWriting;
  const std::array<asio::const_buffer, 2> buffers{asio::buffer(output_), asio::buffer(kNewline)};
  asio::async_write(
      socket_, buffers,
      [self = shared_as<TcpConnection>()](const error_code& error, std::size_t /*count*/) {
        if (error) {
          self->close(error.message());
          return;
        }
        self->stage_ = Stage::kAssembling;
        self->run_next_line();
      });
}

void TcpConnection::close_socket() {
  error_code ignored;
  std::ignore = socket_.close(ignored);
}

}  // namespace openscope

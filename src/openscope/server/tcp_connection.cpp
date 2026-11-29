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

}  // namespace

TcpConnection::TcpConnection(const ConnectionContext& context, tcp::socket socket, std::string peer)
    : socket_(std::move(socket)),
      idle_timer_(socket_.get_executor(), context.idle_timeout),
      link_(context, socket_.get_executor(), std::move(peer)) {}

void TcpConnection::start() {
  link_.log("connect");
  arm_idle_timer();
  read();
}

void TcpConnection::close(std::string_view reason) {
  if (closed_) {
    return;
  }
  closed_ = true;
  link_.end();
  error_code ignored;
  std::ignore = socket_.close(ignored);
  idle_timer_.cancel();
  link_.log("disconnect", {{"reason", reason}});
}

void TcpConnection::read() {
  if (reading_ || closed_ || received_.size() >= chunk_.size()) {
    return;
  }
  reading_ = true;
  // Into chunk_, which nothing else touches while the read is pending, then onto received_.
  socket_.async_read_some(asio::buffer(chunk_), [self = shared_from_this()](const error_code& error,
                                                                            std::size_t count) {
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
  if (stage_ != Stage::kAssembling || closed_) {
    read();
    return;
  }
  const std::size_t newline = received_.find('\n');
  const std::size_t taken = std::min(newline, received_.size());
  line_.append(received_, 0, std::min(taken, kKeptLineLength - line_.size()));
  received_.erase(0, newline == std::string::npos ? taken : taken + 1);
  if (newline != std::string::npos) {
    run_line();
  }
  read();
}

void TcpConnection::run_line() {
  if (line_.ends_with('\r')) {
    line_.pop_back();
  }
  stage_ = Stage::kExecuting;
  // A Session waiting for a reply is not idle, however long it waits.
  idle_timer_.pause();
  // The handler keeps the connection alive while the line runs, even with no I/O pending (a full
  // input buffer). A held line's handler is dropped when `close` ends the Session.
  link_.execute(std::exchange(line_, {}),
                [self = shared_from_this()](std::optional<std::string> reply) {
                  self->reply(std::move(reply));
                });
}

void TcpConnection::reply(std::optional<std::string> text) {
  arm_idle_timer();  // Idle from the reply on, which also bounds a write the client never reads.
  if (!text) {
    stage_ = Stage::kAssembling;
    run_next_line();
    return;
  }
  output_ = std::move(*text);
  stage_ = Stage::kWriting;
  const std::array<asio::const_buffer, 2> buffers{asio::buffer(output_), asio::buffer(kNewline)};
  asio::async_write(socket_, buffers,
                    [self = shared_from_this()](const error_code& error, std::size_t /*count*/) {
                      if (error) {
                        self->close(error.message());
                        return;
                      }
                      self->stage_ = Stage::kAssembling;
                      self->run_next_line();
                    });
}

void TcpConnection::arm_idle_timer() {
  idle_timer_.restart([self = shared_from_this()] { self->close("idle timeout"); });
}

}  // namespace openscope

#include "openscope/server/scpi_server.hpp"

#include <netinet/tcp.h>

#include <boost/asio/detail/socket_option.hpp>
#include <boost/asio/error.hpp>
#include <boost/asio/io_context.hpp>
#include <boost/asio/ip/address.hpp>
#include <boost/asio/ip/tcp.hpp>
#include <boost/system/detail/error_code.hpp>
#include <memory>
#include <sstream>
#include <string>
#include <tuple>
#include <utility>
#include <vector>

#include "openscope/instrument.hpp"
#include "openscope/server/connection.hpp"
#include "openscope/server/json_log.hpp"
#include "openscope/server/server_options.hpp"
#include "openscope/server/session_link.hpp"
#include "openscope/server/tcp_connection.hpp"
#include "openscope/server/websocket_connection.hpp"

namespace openscope {

namespace asio = boost::asio;
using asio::ip::tcp;
using boost::system::error_code;

namespace {

/// `host:port` of `endpoint`, as logs name a client; an IPv6 host is in brackets (`[::1]:5025`),
/// so the port can be split off.
std::string describe(const tcp::endpoint& endpoint) {
  std::ostringstream text;
  text << endpoint;
  return text.str();
}

/// A TCP socket option that is an int.
template <int Name>
using TcpOption = asio::detail::socket_option::integer<IPPROTO_TCP, Name>;

/// An acceptor listening as `options` say, with TCP keepalive on at ScpiServer's probe settings
/// and Nagle's algorithm off (each reply goes out when written, not when the one before is ACKed:
/// #58). They are set before it listens, and Linux gives every socket it accepts the same options.
/// Throws boost::system::system_error when the address is not an IP address or cannot be bound.
tcp::acceptor listening_acceptor(asio::io_context& io, const ServerOptions& options) {
  const tcp::endpoint endpoint(asio::ip::make_address(options.address), options.port);
  tcp::acceptor acceptor(io, endpoint.protocol());
  acceptor.set_option(tcp::acceptor::reuse_address(true));
  acceptor.set_option(tcp::acceptor::keep_alive(true));
  acceptor.set_option(tcp::no_delay(true));
  acceptor.set_option(
      TcpOption<TCP_KEEPIDLE>(static_cast<int>(ScpiServer::kKeepAliveIdle.count())));
  acceptor.set_option(
      TcpOption<TCP_KEEPINTVL>(static_cast<int>(ScpiServer::kKeepAliveInterval.count())));
  acceptor.set_option(TcpOption<TCP_KEEPCNT>(ScpiServer::kKeepAliveProbes));
  acceptor.bind(endpoint);
  acceptor.listen();
  return acceptor;
}

}  // namespace

ScpiServer::ScpiServer(asio::io_context& io, Instrument& instrument, const ServerOptions& options,
                       JsonLog& log)
    : acceptor_(listening_acceptor(io, options)),
      accept_retry_(io),
      port_(acceptor_.local_endpoint().port()),
      execution_(kMaxExecutionThreads),
      context_{.instrument = &instrument,
               .execution = &execution_,
               .log = &log,
               .idle_timeout = options.idle_timeout},
      transport_(options.transport),
      allowed_origins_(options.allowed_origins) {
  log.write("listening",
            {{"address", options.address},
             {"port", port_},
             {"transport", transport_ == Transport::kWebSocket ? "websocket" : "tcp"}});
  accept();
}

ScpiServer::~ScpiServer() {
  for (const std::weak_ptr<Connection>& connection : connections_) {
    if (const std::shared_ptr<Connection> open = connection.lock()) {
      // Closing ends a Session this server opened, which cannot fail; only writing the log line
      // can (out of memory), and a destructor has nowhere to report that, so the next one closes.
      try {
        open->close("server stopped");
      } catch (...) {  // NOLINT(bugprone-empty-catch): see above.
      }
    }
  }
  // Runs what is still queued, the Sessions' closes included, before the Instrument may go.
  execution_.join();
}

void ScpiServer::accept() {
  acceptor_.async_accept([this](const error_code& error, tcp::socket socket) {
    if (error == asio::error::operation_aborted) {
      return;
    }
    if (!error) {
      admit(std::move(socket));
      accept();
      return;
    }
    // Such as running out of file descriptors: retrying at once would spin and flood the log.
    context_.log->write("error", {{"error", error.message()}});
    accept_retry_.expires_after(kAcceptRetryDelay);
    accept_retry_.async_wait([this](const error_code& wait_error) {
      if (!wait_error) {
        accept();
      }
    });
  });
}

std::shared_ptr<Connection> ScpiServer::oldest_without_a_line() const {
  for (const std::weak_ptr<Connection>& connection : connections_) {
    std::shared_ptr<Connection> open = connection.lock();
    if (open != nullptr && !open->has_run_line()) {
      return open;
    }
  }
  return nullptr;
}

void ScpiServer::admit(tcp::socket socket) {
  std::erase_if(connections_, [](const std::weak_ptr<Connection>& connection) {
    const std::shared_ptr<Connection> open = connection.lock();
    return open == nullptr || open->closed();
  });
  error_code error;
  const tcp::endpoint endpoint = socket.remote_endpoint(error);
  if (error) {  // Gone before it was accepted.
    return;
  }
  std::string peer = describe(endpoint);
  if (connections_.size() >= kMaxClients) {
    const std::shared_ptr<Connection> unused = oldest_without_a_line();
    if (unused == nullptr) {
      std::ignore = socket.close(error);
      // Logged once the socket is closed, as `disconnect` is (#72): the client may act on the
      // event.
      log_refusal(*context_.log, peer, "too many clients");
      return;
    }
    unused->close("made room for a new client");
  }
  std::shared_ptr<Connection> connection;
  if (transport_ == Transport::kWebSocket) {
    connection = std::make_shared<WebSocketConnection>(context_, allowed_origins_,
                                                       std::move(socket), std::move(peer));
  } else {
    connection = std::make_shared<TcpConnection>(context_, std::move(socket), std::move(peer));
  }
  connections_.push_back(connection);
  connection->start();
}

}  // namespace openscope

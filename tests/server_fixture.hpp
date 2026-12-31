#pragma once

// What the server tests share (#13, #90): a ScpiServer on its own I/O thread with its log parsed,
// a raw-socket TCP client, and helpers that fill a server to its client limit.

#include <gmock/gmock.h>
#include <gtest/gtest.h>
#include <sys/socket.h>

#include <algorithm>
#include <boost/asio/buffer.hpp>
#include <boost/asio/error.hpp>
#include <boost/asio/io_context.hpp>
#include <boost/asio/ip/address.hpp>
#include <boost/asio/ip/address_v4.hpp>
#include <boost/asio/ip/tcp.hpp>
#include <boost/asio/post.hpp>
#include <boost/asio/read_until.hpp>
#include <boost/asio/write.hpp>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <future>
#include <iterator>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <ostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <type_traits>
#include <utility>
#include <vector>

#include "eventually.hpp"
#include "openscope/instrument.hpp"
#include "openscope/server/json_log.hpp"
#include "openscope/server/scpi_server.hpp"
#include "openscope/server/server_options.hpp"

namespace openscope::test {

/// How long a test watches for something that should not happen.
inline constexpr std::chrono::milliseconds kQuiet{300};

/// The JSON objects of a log's `text`, one per line; a line that is not JSON is skipped (the
/// engine's `--help` text, say).
inline std::vector<nlohmann::json> parse_events(const std::string& text) {
  std::vector<nlohmann::json> parsed;
  std::istringstream lines(text);
  for (std::string line; std::getline(lines, line);) {
    nlohmann::json event = nlohmann::json::parse(line, nullptr, false);
    if (event.is_object()) {
      parsed.push_back(std::move(event));
    }
  }
  return parsed;
}

/// The Session a `connect` event names.
inline SessionId session_of(const nlohmann::json& connect) {
  return SessionId{connect["session"].get<std::uint64_t>()};
}

/// Whether the Instrument has closed `session` within `patience`: it no longer takes lines.
inline bool session_closes(Instrument& instrument, SessionId session,
                           std::chrono::steady_clock::duration patience = kPatience) {
  return eventually(
      [&] {
        try {
          instrument.execute(session, "", [](const std::optional<std::string>&) {});
          return false;
        } catch (const std::out_of_range&) {
          return true;
        } catch (const std::logic_error&) {  // Its line is held: still open.
          return false;
        }
      },
      patience);
}

/// The `events` named `name`, in order.
inline std::vector<nlohmann::json> events_named(const std::vector<nlohmann::json>& events,
                                                std::string_view name) {
  std::vector<nlohmann::json> named;
  std::ranges::copy_if(events, std::back_inserter(named),
                       [&](const nlohmann::json& event) { return event["event"] == name; });
  return named;
}

/// The first of `events` named `name`, or null.
inline nlohmann::json first_event(const std::vector<nlohmann::json>& events,
                                  std::string_view name) {
  std::vector<nlohmann::json> named = events_named(events, name);
  return named.empty() ? nlohmann::json() : named.front();
}

/// The descriptors this process could have open: more than any test opens.
inline constexpr int kMostDescriptors = 4096;

/// The server's socket for the connection from the client at `client_port`: the descriptor of
/// this process bound to `server_port` whose peer is at `client_port`, or -1.
inline int server_socket(std::uint16_t server_port, std::uint16_t client_port) {
  const auto port_of = [](int descriptor, auto name) -> std::uint16_t {
    boost::asio::ip::tcp::endpoint endpoint;
    auto size = static_cast<socklen_t>(endpoint.capacity());
    return name(descriptor, endpoint.data(), &size) == 0 ? endpoint.port() : 0;
  };
  for (int descriptor = 0; descriptor < kMostDescriptors; ++descriptor) {
    if (port_of(descriptor, ::getsockname) == server_port &&
        port_of(descriptor, ::getpeername) == client_port) {
      return descriptor;
    }
  }
  return -1;
}

/// A log's text that also notes, for every `refuse` and `disconnect` line, whether the server's
/// socket for its peer was still open as the line was written. A client may act on an event at
/// once, so the socket must be closed before the event is logged (#72); a test that looks only
/// after the fact cannot see a close that comes just behind the log line.
class SocketWatchingBuffer : public std::stringbuf {
 public:
  /// The events logged while the socket they report on was still open.
  [[nodiscard]] const std::vector<std::string>& logged_while_open() const { return open_; }

 protected:
  /// Looks at each line the log has flushed since the last call.
  int sync() override {
    const std::string_view text = view();
    for (std::size_t end = text.find('\n', checked_); end != std::string_view::npos;
         end = text.find('\n', checked_)) {
      note(nlohmann::json::parse(text.substr(checked_, end - checked_)));
      checked_ = end + 1;
    }
    return 0;
  }

 private:
  void note(const nlohmann::json& event) {
    const std::string name = event["event"];
    if (name == "listening") {
      port_ = event["port"];
    } else if (name == "refuse" || name == "disconnect") {
      const std::string peer = event["peer"];  // `host:port`, the port after the last colon.
      const auto client_port =
          static_cast<std::uint16_t>(std::stoi(peer.substr(peer.rfind(':') + 1)));
      if (server_socket(port_, client_port) != -1) {
        open_.push_back(name);
      }
    }
  }

  std::size_t checked_ = 0;
  std::uint16_t port_ = 0;
  std::vector<std::string> open_;
};

/// A ScpiServer on a free loopback port, run on its own I/O thread like the engine's.
class RunningServer {
 public:
  RunningServer(Instrument& instrument, const ServerOptions& options)
      : server_(io_, instrument, options, log_), io_thread_([this] { io_.run(); }) {}

  RunningServer(const RunningServer&) = delete;
  RunningServer& operator=(const RunningServer&) = delete;
  RunningServer(RunningServer&&) = delete;
  RunningServer& operator=(RunningServer&&) = delete;
  ~RunningServer() { stop(); }

  [[nodiscard]] std::uint16_t port() const { return server_.port(); }

  /// Every event logged so far, parsed. The log is read on the I/O thread, which writes it.
  std::vector<nlohmann::json> events() {
    return parse_events(on_io_thread([&] { return log_buffer_.str(); }));
  }

  /// The `refuse` and `disconnect` events logged while their socket was still open: none, when
  /// the server closes a socket before it logs it.
  std::vector<std::string> events_logged_while_socket_open() {
    return on_io_thread([&] { return log_buffer_.logged_while_open(); });
  }

  /// Every event logged, once one named `name` has been; fails the test if none is within
  /// kPatience. A connection that the client closes is logged only once the server sees it.
  std::vector<nlohmann::json> events_once_logged(std::string_view name) {
    std::vector<nlohmann::json> logged;
    if (!eventually([&] {
          logged = events();
          return !first_event(logged, name).is_null();
        })) {
      ADD_FAILURE() << "no " << name << " event logged";
    }
    return logged;
  }

  /// The first event named `name`, once one has been logged; see events_once_logged.
  nlohmann::json first_logged(std::string_view name) {
    return first_event(events_once_logged(name), name);
  }

 private:
  void stop() {
    if (io_thread_.joinable()) {
      io_.stop();
      io_thread_.join();
    }
  }

  /// What `read` returns when run on the I/O thread, which owns the log.
  template <typename Read>
  std::invoke_result_t<Read> on_io_thread(Read read) {
    std::promise<std::invoke_result_t<Read>> result;
    boost::asio::post(io_, [&] { result.set_value(read()); });
    return result.get_future().get();
  }

  SocketWatchingBuffer log_buffer_;
  std::ostream log_text_{&log_buffer_};
  JsonLog log_{log_text_};
  boost::asio::io_context io_;
  ScpiServer server_;
  std::thread io_thread_;
};

/// Runs `io` until its work is done or `patience` passes; then cancels what `socket` has pending
/// and lets the handlers see that. How the test clients put a deadline on every read.
inline void run_for(boost::asio::io_context& io, boost::asio::ip::tcp::socket& socket,
                    std::chrono::milliseconds patience) {
  io.restart();
  io.run_for(patience);
  if (!io.stopped()) {  // Timed out: cancel the read and let its handler see that.
    socket.cancel();
    io.restart();
    io.run();
  }
}

/// A SCPI client on a raw socket, with a deadline on every read.
class Client {
 public:
  explicit Client(std::uint16_t port,
                  const boost::asio::ip::address& host = boost::asio::ip::address_v4::loopback()) {
    socket_.connect({host, port});
  }

  /// The port of this end of the connection.
  [[nodiscard]] std::uint16_t local_port() const { return socket_.local_endpoint().port(); }

  /// This client as the server's log names it.
  [[nodiscard]] std::string peer() const {
    std::ostringstream text;
    text << socket_.local_endpoint();
    return text.str();
  }

  /// How many bytes have arrived that nothing has read yet, without reading them.
  [[nodiscard]] std::size_t unread() const { return socket_.available(); }

  /// Sends `text` as it is: terminators are the caller's.
  void send(std::string_view text) { boost::asio::write(socket_, boost::asio::buffer(text)); }

  /// The next reply line without its `\n`; nullopt when none arrives within `patience` or the
  /// server has closed the connection.
  std::optional<std::string> read_line(std::chrono::milliseconds patience = kPatience) {
    std::optional<std::string> line;
    boost::asio::async_read_until(socket_, boost::asio::dynamic_buffer(received_), '\n',
                                  [&](const auto& error, std::size_t length) {
                                    if (error) {
                                      closed_ = error != boost::asio::error::operation_aborted;
                                      return;
                                    }
                                    line = received_.substr(0, length - 1);
                                    received_.erase(0, length);
                                  });
    run_for(io_, socket_, patience);
    return line;
  }

  /// Sends `line` with a `\n` and returns its reply.
  std::optional<std::string> query(std::string_view line) {
    send(std::string(line) + '\n');
    return read_line();
  }

  /// Whether the server closes the connection within `patience`; reply lines before that are
  /// skipped.
  bool closed_by_server(std::chrono::milliseconds patience = kPatience) {
    while (!closed_ && read_line(patience)) {
    }
    return closed_;
  }

 private:
  boost::asio::io_context io_;
  boost::asio::ip::tcp::socket socket_{io_};
  std::string received_;
  bool closed_ = false;
};

/// A client of type `C` (Client or another transport's, constructed from the port) that the
/// server has admitted: it answers `*IDN?`. Retries while the server is still at its client limit,
/// since a disconnect frees a slot only once the server has seen it.
template <typename C>
std::unique_ptr<C> admitted(std::uint16_t port) {
  std::unique_ptr<C> client;
  if (!eventually([&] {
        client = std::make_unique<C>(port);
        return client->query("*IDN?").has_value();
      })) {
    ADD_FAILURE() << "no connection admitted";
  }
  return client;
}

/// ScpiServer::kMaxClients admitted clients of type `C`, which fill the server.
template <typename C>
std::vector<std::unique_ptr<C>> all_admitted(std::uint16_t port) {
  std::vector<std::unique_ptr<C>> clients;
  for (std::size_t i = 0; i < ScpiServer::kMaxClients; ++i) {
    clients.push_back(admitted<C>(port));
  }
  return clients;
}

/// ScpiServer::kMaxClients raw connections, oldest first, that have each sent `bytes`. They hold
/// every slot.
inline std::vector<std::unique_ptr<Client>> all_connected(std::uint16_t port,
                                                          std::string_view bytes = "") {
  std::vector<std::unique_ptr<Client>> clients;
  for (std::size_t i = 0; i < ScpiServer::kMaxClients; ++i) {
    clients.push_back(std::make_unique<Client>(port));
    clients.back()->send(bytes);
  }
  return clients;
}

/// The peers of `events`, in order, as the log names them.
inline std::vector<std::string> peers_of(const std::vector<nlohmann::json>& events) {
  std::vector<std::string> peers;
  std::ranges::transform(events, std::back_inserter(peers), [](const nlohmann::json& event) {
    return event["peer"].get<std::string>();
  });
  return peers;
}

/// Matches the reply to `*IDN?`, which shows that a line ran and the connection works.
inline auto idn_reply() { return testing::Optional(testing::StartsWith("OpenScope,")); }

/// `all_connected`, once each has also answered `*IDN?`, so every line in `bytes` has run.
inline std::vector<std::unique_ptr<Client>> all_answering(std::uint16_t port,
                                                          std::string_view bytes) {
  std::vector<std::unique_ptr<Client>> clients = all_connected(port, bytes);
  for (const std::unique_ptr<Client>& client : clients) {
    EXPECT_THAT(client->query("*IDN?"), idn_reply());
  }
  return clients;
}

}  // namespace openscope::test

#pragma once

#include <boost/asio/ip/tcp.hpp>
#include <boost/beast/core/flat_buffer.hpp>
#include <boost/beast/http/empty_body.hpp>
#include <boost/beast/http/message.hpp>
#include <boost/beast/http/parser.hpp>
#include <boost/beast/http/string_body.hpp>
#include <boost/beast/websocket/rfc6455.hpp>
#include <boost/beast/websocket/stream.hpp>
#include <chrono>
#include <cstddef>
#include <deque>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "openscope/server/connection.hpp"
#include "openscope/server/session_link.hpp"

namespace openscope {

/// The transport of one SCPI client over WebSocket, the web display's (ADR 0001, #90): its socket
/// and how lines and replies are framed on it; the lifecycle around them is Connection's.
///
/// - The upgrade request must carry exactly one `Origin` header, equal to one of the allowed
///   origins; otherwise it is answered 403 and the connection closes, logged as `refuse`. Any
///   other request that is not a WebSocket upgrade is answered 400: nothing else is served. The
///   Session is opened once the upgrade is accepted.
/// - Each text message is one line; a trailing `\n` or `\r\n` is dropped. A binary message closes
///   the connection with 1003, and a message longer than kKeptLineLength with 1009 (as any
///   protocol error closes it with the code RFC 6455 gives).
/// - Each line that has a reply gets it back as one binary message, the bytes a TCP connection
///   would send without the `\n`; a line without a reply sends nothing. Lines run one at a time,
///   in order: messages that arrive while a line runs wait, and once kReadAheadBytes of them wait
///   reading stops until they run, so a client that sends faster than it reads is slowed by TCP.
/// - The idle timeout is the TCP connection's, and it also bounds the upgrade. A disconnect ends
///   the Session at once, dropping a line it has held. A closing handshake (either side's close
///   frame) ends it when the client closes TCP, or after kClosingTimeout at the latest.
///
/// Every member runs on the I/O thread, the socket's executor.
class WebSocketConnection final : public Connection {
 public:
  /// How long a closing handshake may take, from either side's close frame until the client has
  /// closed TCP, before the socket is closed anyway. A browser closes at once; a client that never
  /// does is closed after this, and with it its Session, also while a line waits on `*OPC?`.
  static constexpr std::chrono::seconds kClosingTimeout{1};

  /// Serves the client at `peer` on `socket`, a connection just accepted, once its upgrade request
  /// comes from one of `allowed_origins`, which must stay until the connection has closed (the
  /// server's, which closes its connections before it goes).
  WebSocketConnection(const ConnectionContext& context,
                      const std::vector<std::string>& allowed_origins,
                      boost::asio::ip::tcp::socket socket, std::string peer);

  /// Reads the upgrade request.
  void start() override;

 private:
  /// Accepts the upgrade request just read, or refuses it.
  void upgrade(const boost::system::error_code& error);
  /// Answers 403 to an upgrade request from an origin that is not allowed, then closes.
  void refuse_origin();
  /// Opens the Session once the upgrade is accepted, and starts reading lines.
  void serve();
  /// Reads the next message unless kReadAheadBytes of lines already wait. It keeps reading while a
  /// line runs, so a disconnect ends a held line's wait at once.
  ///
  /// shortcut: as over TCP, a client that sends kReadAheadBytes of lines behind a held line and
  /// then disconnects is seen only when the line ends.
  void read();
  /// Takes the message just read as a line: runs it, or queues it until the running line is done.
  void take_message();
  /// Runs `line` in the Session; no other line runs until its reply is written.
  void start_line(std::string line);
  /// Writes the reply as one binary message, if there is one, then runs the next line.
  void handle_reply(std::optional<std::string> text) override;
  /// Runs the oldest line that waited, if any, and reads on.
  void next_line();
  /// Ends the Session at once and closes the WebSocket with `code` (unlike `close`): sends the
  /// close frame and waits for the client's (kClosingTimeout at most, or the idle timeout while the
  /// frame waits behind a write the client is not reading), then closes the socket and
  /// logs `reason`.
  void close_with_code(boost::beast::websocket::close_code code, std::string_view reason);
  void close_socket() override;

  const std::vector<std::string>* allowed_origins_;
  boost::beast::websocket::stream<boost::asio::ip::tcp::socket> stream_;
  /// What the upgrade request is read into, then each message.
  boost::beast::flat_buffer buffer_;
  boost::beast::http::request_parser<boost::beast::http::empty_body> request_;
  /// The 403 answer being written to a refused upgrade request.
  boost::beast::http::response<boost::beast::http::string_body> refusal_;
  /// Lines received while another runs, oldest first.
  std::deque<std::string> waiting_;
  /// The bytes of waiting_, a byte more for each line.
  std::size_t waiting_bytes_ = 0;
  /// The reply being written.
  std::string output_;
  /// A line is running or its reply is being written.
  bool busy_ = false;
  bool reading_ = false;
};

}  // namespace openscope

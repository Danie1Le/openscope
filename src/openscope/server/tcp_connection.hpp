#pragma once

#include <array>
#include <boost/asio/ip/tcp.hpp>
#include <cstdint>
#include <optional>
#include <string>

#include "openscope/server/connection.hpp"
#include "openscope/server/session_link.hpp"

namespace openscope {

/// The transport of one SCPI client over TCP (#13): its socket and how lines and replies are
/// framed on it; the lifecycle around them is Connection's. A line ends at `\n`, and an optional
/// `\r` before it is dropped; a line longer than Instrument::kMaxLineLength is passed on cut short,
/// so the Instrument rejects it with -363. Lines run one at a time: the next is taken from the
/// received bytes only once the one before has replied and the reply is written, so a client that
/// sends faster than it reads is slowed by TCP instead of filling memory. A reply goes back as one
/// line ending in `\n`. A line of HTTP or TLS closes the connection: what follows it is not SCPI,
/// and may be lines a web page chose (#129).
///
/// Every member runs on the I/O thread, the socket's executor.
class TcpConnection final : public Connection {
 public:
  /// Serves the client at `peer` on `socket`, a connection just accepted.
  TcpConnection(const ConnectionContext& context, boost::asio::ip::tcp::socket socket,
                std::string peer);

  /// Opens the Session and starts reading lines.
  void start() override;

 private:
  /// Where the connection is with its current line.
  enum class Stage : std::uint8_t {
    /// Assembling the next line from the bytes received.
    kAssembling,
    /// The line is in the Instrument and has not replied: the idle timer is off.
    kExecuting,
    /// The reply is being written; the next line waits for it, but the idle timer runs.
    kWriting,
  };

  /// Reads more bytes unless a chunk's worth is already waiting. It keeps reading while a line
  /// waits for its reply, so a disconnect ends the wait at once.
  ///
  /// shortcut: a client that sends a chunk's worth behind a held line and then disconnects is
  /// seen only when the line ends (the Single completes, or `STOP`, `RUN` or `*RST` from any
  /// client); peeking for the close without reading would need a platform-specific poll.
  void read();
  /// Unless a line is running, moves received bytes into the line being assembled and runs it
  /// once its `\n` has arrived, or refuses the client if it is HTTP or TLS. Then reads more.
  void run_next_line();
  /// Writes the reply with its `\n`, if there is one, then runs the next line.
  void handle_reply(std::optional<std::string> text) override;
  void close_socket() override;

  boost::asio::ip::tcp::socket socket_;
  /// What one read receives into.
  std::array<char, kReadAheadBytes> chunk_{};
  /// Bytes received and not yet taken into a line: less than two chunks.
  std::string received_;
  /// The line being assembled, cut at kKeptLineLength bytes.
  std::string line_;
  /// The reply being written, without its `\n`.
  std::string output_;
  Stage stage_ = Stage::kAssembling;
  bool reading_ = false;
};

}  // namespace openscope

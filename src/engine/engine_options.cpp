#include "engine/engine_options.hpp"

#include <algorithm>
#include <boost/asio/ip/address.hpp>
#include <boost/system/detail/error_code.hpp>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <format>
#include <limits>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

#include "engine/parse_in_range.hpp"
#include "openscope/scpi/ascii.hpp"
#include "openscope/server/server_options.hpp"

namespace openscope {

namespace {

/// The largest `--port`.
constexpr std::uint16_t kMaxPort = std::numeric_limits<std::uint16_t>::max();
/// The `--idle-timeout` range, in seconds.
constexpr std::chrono::seconds::rep kMinIdleTimeout = 1;
/// See kMinIdleTimeout: one day.
constexpr std::chrono::seconds::rep kMaxIdleTimeout = 86400;

/// `text` as a whole number from `min` to `max`. Throws std::invalid_argument naming `option`.
template <typename Number>
Number parse_number(std::string_view option, std::string_view text, Number min, Number max) {
  const std::optional<Number> value = parse_in_range(text, min, max);
  if (!value) {
    throw std::invalid_argument(
        std::format("{} takes a whole number from {} to {}, not '{}'", option, min, max, text));
  }
  return *value;
}

/// `text` if it is an IP address, as ScpiServer reads it. Throws std::invalid_argument naming
/// `option` otherwise.
std::string parse_address(std::string_view option, std::string_view text) {
  boost::system::error_code error;
  std::ignore = boost::asio::ip::make_address(text, error);
  if (error) {
    throw std::invalid_argument(
        std::format("{} takes an IPv4 or IPv6 address, not '{}'", option, text));
  }
  return std::string(text);
}

/// `text` if it is an origin as a browser sends it in the `Origin` header, which the WebSocket
/// server compares exactly: `http://` or `https://`, then the host in lower case and an optional
/// port, with no path. Throws std::invalid_argument naming `option` otherwise, so an origin that
/// could never match (a trailing `/`, upper case) is caught at start.
std::string parse_origin(std::string_view option, std::string_view text) {
  using scpi::ascii::is_digit;
  using scpi::ascii::is_lower;
  const auto host_character = [](char c) {
    return is_lower(c) || is_digit(c) ||
           std::string_view(".-:[]").find(c) != std::string_view::npos;
  };
  std::string_view host = text;
  const bool scheme = host.starts_with("http://") || host.starts_with("https://");
  host.remove_prefix(scheme ? host.find("//") + 2 : 0);
  // A host starts with a letter, a digit or the `[` of an IPv6 address, never punctuation.
  const bool host_start =
      !host.empty() && (is_lower(host.front()) || is_digit(host.front()) || host.front() == '[');
  if (!scheme || !host_start || !std::ranges::all_of(host, host_character)) {
    throw std::invalid_argument(std::format(
        "{} takes an origin such as http://localhost:5173 (lower case, no path), not '{}'", option,
        text));
  }
  return std::string(text);
}

/// The defaults as the usage names them: `a and b`.
std::string as_english_list(const std::vector<std::string>& items) {
  std::string text;
  for (std::size_t i = 0; i < items.size(); ++i) {
    if (i > 0) {
      text += i + 1 == items.size() ? " and " : ", ";
    }
    text += items[i];
  }
  return text;
}

}  // namespace

std::string engine_usage() {
  const EngineOptions defaults;
  return std::format(
      "Usage: openscope-engine [options]\n"
      "\n"
      "Runs the OpenScope instrument live and serves SCPI over TCP, and over WebSocket for the\n"
      "web display with --ws-port. Logs go to standard error as one JSON object per line. Stop it\n"
      "with Ctrl+C (SIGINT) or SIGTERM.\n"
      "\n"
      "Options:\n"
      "  --address <ip>          Local IP address to listen on (default {}). Any other\n"
      "                          address exposes the instrument, which has no authentication,\n"
      "                          to the network. Host names are not resolved.\n"
      "  --port <0-{}>        TCP port (default {}); 0 picks a free port, logged at start.\n"
      "  --ws-port <0-{}>     Also serve WebSocket on this port (off by default); 0 picks a\n"
      "                          free port, logged at start. Same address and idle timeout.\n"
      "  --ws-origin <origin>    An Origin the WebSocket server accepts, as a browser sends it\n"
      "                          (http://host:port); repeat it to allow several. Replaces the\n"
      "                          default, {}. Any other\n"
      "                          Origin, or none, is refused.\n"
      "  --idle-timeout <{}-{}>\n"
      "                          Seconds a client may stay silent before it is disconnected\n"
      "                          (default {}). A client waiting on *OPC? is never idle.\n"
      "  --seed <n>              Seed of the generators' noise (default {}).\n"
      "  -h, --help              Print this help and exit.\n",
      defaults.server.address, kMaxPort, defaults.server.port, kMaxPort,
      as_english_list(defaults.server.allowed_origins), kMinIdleTimeout, kMaxIdleTimeout,
      std::chrono::duration_cast<std::chrono::seconds>(defaults.server.idle_timeout).count(),
      defaults.seed);
}

EngineOptions parse_engine_options(std::span<const std::string_view> arguments) {
  EngineOptions options;
  std::optional<std::uint16_t> websocket_port;
  std::vector<std::string> origins;  // Any given replace the defaults.
  for (auto argument = arguments.begin(); argument != arguments.end(); ++argument) {
    const std::string_view option = *argument;
    const auto value = [&] {
      if (++argument == arguments.end()) {
        throw std::invalid_argument(std::format("{} needs a value", option));
      }
      return *argument;
    };
    if (option == "-h" || option == "--help") {
      options.help = true;
    } else if (option == "--address") {
      options.server.address = parse_address(option, value());
    } else if (option == "--port") {
      options.server.port = parse_number<std::uint16_t>(option, value(), 0, kMaxPort);
    } else if (option == "--ws-port") {
      websocket_port = parse_number<std::uint16_t>(option, value(), 0, kMaxPort);
    } else if (option == "--ws-origin") {
      origins.push_back(parse_origin(option, value()));
    } else if (option == "--idle-timeout") {
      options.server.idle_timeout =
          std::chrono::seconds(parse_number(option, value(), kMinIdleTimeout, kMaxIdleTimeout));
    } else if (option == "--seed") {
      options.seed = parse_number<std::uint64_t>(option, value(), 0,
                                                 std::numeric_limits<std::uint64_t>::max());
    } else {
      throw std::invalid_argument(std::format("unknown option '{}'", option));
    }
  }
  if (!origins.empty() && !websocket_port) {
    throw std::invalid_argument("--ws-origin needs --ws-port");
  }
  if (websocket_port) {
    // After the loop, so --address and --idle-timeout apply wherever they stand.
    options.websocket = options.server;
    options.websocket->transport = Transport::kWebSocket;
    options.websocket->port = *websocket_port;
    if (!origins.empty()) {
      options.websocket->allowed_origins = std::move(origins);
    }
  }
  return options;
}

}  // namespace openscope

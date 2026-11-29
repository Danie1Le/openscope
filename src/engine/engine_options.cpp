#include "engine/engine_options.hpp"

#include <algorithm>
#include <array>
#include <boost/asio/ip/address.hpp>
#include <boost/asio/ip/address_v4.hpp>
#include <boost/asio/ip/address_v6.hpp>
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
/// The 16-bit pieces of an IPv6 address.
constexpr std::size_t kIpv6Pieces = 8;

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

/// Why `host` is not a host as a browser writes it in an origin, or empty if it is: a name of
/// lower-case labels (letters, digits, `-`), an IPv4 address in dotted decimal, or an IPv6 address
/// in brackets. A name whose last label is a number is read as an IPv4 address, as a browser does.
/// `address` as the WHATWG URL Standard serializes an IPv6 address, which is how a browser writes
/// it in an origin: eight lower-case hex pieces without leading zeros, the first longest run of
/// two or more zero pieces written `::`, and never an embedded IPv4 address (`::ffff:7f00:1`).
std::string url_ipv6(const boost::asio::ip::address_v6& address) {
  const boost::asio::ip::address_v6::bytes_type bytes = address.to_bytes();
  std::array<unsigned, kIpv6Pieces> pieces{};
  for (std::size_t i = 0; i < pieces.size(); ++i) {
    pieces.at(i) = (static_cast<unsigned>(bytes.at(2 * i)) << 8U) | bytes.at((2 * i) + 1);
  }
  // The first longest run of zero pieces, if it is two or more long.
  std::size_t compress = pieces.size();
  std::size_t longest = 1;
  for (std::size_t start = 0; start < pieces.size();) {
    std::size_t end = start;
    while (end < pieces.size() && pieces.at(end) == 0) {
      ++end;
    }
    if (end - start > longest) {
      longest = end - start;
      compress = start;
    }
    start = end == start ? start + 1 : end;
  }
  std::string text;
  for (std::size_t i = 0; i < pieces.size(); ++i) {
    if (i == compress) {
      text += i == 0 ? "::" : ":";
      i += longest - 1;
      continue;
    }
    text += std::format("{:x}", pieces.at(i));
    if (i + 1 < pieces.size()) {
      text += ':';
    }
  }
  return text;
}

/// Whether `label`, the last label of a host name, makes a browser read the host as an IPv4
/// address (the URL Standard's "ends in a number"): all digits, or hex after `0x`.
bool ends_in_a_number(std::string_view label) {
  return (!label.empty() && std::ranges::all_of(label, scpi::ascii::is_digit)) ||
         label.starts_with("0x") || label.starts_with("0X");
}

/// Why `host` is not a host as a browser writes it in an origin, or empty if it is: a name of
/// lower-case labels (letters, digits, `-`, `_`), with at most a final `.`, an IPv4 address in
/// dotted decimal, or an IPv6 address in brackets in the URL Standard's form (url_ipv6). A name
/// whose last label is a number is read as an IPv4 address, as a browser does. Empty labels are
/// refused: no page is served from such a host.
std::string host_problem(std::string_view host) {
  using scpi::ascii::is_digit;
  using scpi::ascii::is_lower;
  boost::system::error_code error;
  if (host.starts_with('[')) {
    const std::string inside(host.substr(1, host.size() - 2));
    const boost::asio::ip::address_v6 address = boost::asio::ip::make_address_v6(inside, error);
    // A zone (`%eth0`) parses here but not in a browser.
    return error || inside.find('%') != std::string::npos || url_ipv6(address) != inside
               ? "an IPv6 host is an address in brackets, in lower case and shortest form: [::1]"
               : "";
  }
  const bool characters = std::ranges::all_of(
      host, [](char c) { return is_lower(c) || is_digit(c) || c == '.' || c == '-' || c == '_'; });
  // A browser keeps one final `.` (`localhost.`); every other label must have something in it.
  const std::string_view labels = host.ends_with('.') ? host.substr(0, host.size() - 1) : host;
  if (!characters || labels.empty() || labels.starts_with('.') || labels.ends_with('.') ||
      labels.find("..") != std::string_view::npos) {
    return "a host is a lower-case name, an IPv4 address or an IPv6 address in brackets";
  }
  if (ends_in_a_number(labels.substr(labels.rfind('.') + 1))) {  // rfind + 1: 0 without a dot.
    const boost::asio::ip::address_v4 address =
        boost::asio::ip::make_address_v4(std::string(labels), error);
    if (error || address.to_string() != host) {
      return "an IPv4 host is four numbers from 0 to 255: 127.0.0.1";
    }
  }
  return "";
}

/// Why `text` is not an origin as a browser serializes it (RFC 6454, 6.2), or empty if it is:
/// `http://` or `https://`, a host (host_problem), and `:port` only when the port is not the
/// scheme's default, which a browser leaves out.
std::string origin_problem(std::string_view text) {
  std::string_view rest = text;
  std::string_view default_port;
  if (rest.starts_with("http://")) {
    default_port = "80";
  } else if (rest.starts_with("https://")) {
    default_port = "443";
  } else {
    return "it starts with http:// or https://";
  }
  rest.remove_prefix(rest.find("//") + 2);
  // The host is the bracketed IPv6 address, or everything up to a `:`.
  const std::size_t host_end =
      rest.starts_with('[') ? std::min(rest.find(']'), rest.size() - 1) + 1 : rest.find(':');
  const std::string_view host = rest.substr(0, host_end);
  if (host.starts_with('[') && !host.ends_with(']')) {
    return "an IPv6 host is an address in brackets, in lower case and shortest form: [::1]";
  }
  rest.remove_prefix(host.size());
  if (!rest.empty()) {
    if (!rest.starts_with(':') || rest.find_first_of(":/", 1) != std::string_view::npos) {
      return "only :port may follow the host, with no path";
    }
    const std::string_view port = rest.substr(1);
    if (port.starts_with('0') || !parse_in_range<std::uint16_t>(port, 1, kMaxPort)) {
      return "a port is a whole number from 1 to 65535";
    }
    if (port == default_port) {
      return std::format("a browser leaves out the default port {}", default_port);
    }
  }
  return host_problem(host);
}

/// `text` if it is an origin as a browser sends it in the `Origin` header, which the WebSocket
/// server compares exactly (origin_problem). Throws std::invalid_argument naming `option` and the
/// problem otherwise, so an origin that could never match is caught at start.
std::string parse_origin(std::string_view option, std::string_view text) {
  if (const std::string problem = origin_problem(text); !problem.empty()) {
    throw std::invalid_argument(
        std::format("{} takes an origin as a browser sends it, such as http://localhost:5173 ({}), "
                    "not '{}'",
                    option, problem, text));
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

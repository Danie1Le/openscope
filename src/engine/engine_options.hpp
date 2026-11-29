#pragma once

#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>

#include "openscope/server/server_options.hpp"

namespace openscope {

/// What `openscope-engine` was asked to do on its command line. The defaults are those of a
/// command line with no options.
struct EngineOptions {
  /// Where the SCPI server over TCP listens and its idle timeout.
  ServerOptions server;
  /// The SCPI server over WebSocket for the web display (ADR 0001), only with `--ws-port`: at
  /// `server`'s address with its idle timeout, on its own port, from the `--ws-origin` origins.
  std::optional<ServerOptions> websocket;
  /// The seed of every Generator's noise (ADR 0003): the same seed gives the same signals.
  std::uint64_t seed = 0;
  /// `--help`: print engine_usage() and exit.
  bool help = false;
};

/// The `--help` text, which documents every option; its defaults and ranges are those
/// parse_engine_options uses.
std::string engine_usage();

/// Parses the command-line `arguments`, without the program name. Throws std::invalid_argument,
/// naming the option, for an unknown option, a missing value, a value out of range, an address
/// that is not an IP address (host names are not resolved), an origin not written as a browser
/// sends it, or `--ws-origin` without `--ws-port`.
EngineOptions parse_engine_options(std::span<const std::string_view> arguments);

}  // namespace openscope

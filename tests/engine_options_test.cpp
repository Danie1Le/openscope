#include "engine/engine_options.hpp"

#include <gmock/gmock.h>
#include <gtest/gtest.h>

#include <chrono>
#include <cstdint>
#include <limits>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "openscope/server/server_options.hpp"

namespace openscope {
namespace {

using testing::HasSubstr;

EngineOptions parse(const std::vector<std::string_view>& arguments) {
  return parse_engine_options(arguments);
}

TEST(EngineOptionsTest, WithoutOptionsListensOnLoopbackPort5025) {
  const EngineOptions options = parse({});

  EXPECT_EQ(options.server.address, "127.0.0.1");
  EXPECT_EQ(options.server.port, 5025);
  EXPECT_EQ(options.server.idle_timeout, std::chrono::minutes(5));
  EXPECT_EQ(options.seed, 0U);
  EXPECT_FALSE(options.help);
}

TEST(EngineOptionsTest, ReadsEveryOption) {
  const EngineOptions options = parse(
      {"--address", "0.0.0.0", "--port", "0", "--idle-timeout", "86400", "--seed", "42", "-h"});

  EXPECT_EQ(options.server.address, "0.0.0.0");
  EXPECT_EQ(options.server.port, 0);
  EXPECT_EQ(options.server.idle_timeout, std::chrono::hours(24));
  EXPECT_EQ(options.seed, 42U);
  EXPECT_TRUE(options.help);
}

TEST(EngineOptionsTest, ReadsTheLargestValues) {
  const EngineOptions options =
      parse({"--port", "65535", "--idle-timeout", "1", "--seed", "18446744073709551615"});

  EXPECT_EQ(options.server.port, 65535);
  EXPECT_EQ(options.server.idle_timeout, std::chrono::seconds(1));
  EXPECT_EQ(options.seed, std::numeric_limits<std::uint64_t>::max());
}

TEST(EngineOptionsTest, HelpHasALongForm) { EXPECT_TRUE(parse({"--help"}).help); }

TEST(EngineOptionsTest, ServesWebSocketOnlyWithAWebSocketPort) {
  EXPECT_FALSE(parse({}).websocket.has_value());
  EXPECT_EQ(parse({}).server.transport, Transport::kTcp);
}

// The WebSocket server listens where the TCP server does, with its idle timeout, whichever comes
// first on the command line; only the port and the origins are its own.
class WebSocketOptionOrderTest : public testing::TestWithParam<std::vector<std::string_view>> {};

TEST_P(WebSocketOptionOrderTest, WebSocketPortTakesTheAddressAndIdleTimeoutWhereverTheyStand) {
  const EngineOptions options = parse(GetParam());

  ASSERT_TRUE(options.websocket.has_value());
  const ServerOptions websocket = options.websocket.value_or(ServerOptions{});
  EXPECT_EQ(websocket.transport, Transport::kWebSocket);
  EXPECT_EQ(websocket.address, "::1");
  EXPECT_EQ(websocket.port, 0);
  EXPECT_EQ(websocket.idle_timeout, std::chrono::seconds(9));
  EXPECT_EQ(websocket.allowed_origins, ServerOptions{}.allowed_origins);
  EXPECT_EQ(options.server.transport, Transport::kTcp);
  EXPECT_EQ(options.server.port, 5025);
}

INSTANTIATE_TEST_SUITE_P(
    Orders, WebSocketOptionOrderTest,
    testing::Values(std::vector<std::string_view>{"--ws-port", "0", "--address", "::1",
                                                  "--idle-timeout", "9"},
                    std::vector<std::string_view>{"--address", "::1", "--idle-timeout", "9",
                                                  "--ws-port", "0"}));

TEST(EngineOptionsTest, WebSocketOriginsReplaceTheDefaultsAndAddUp) {
  const EngineOptions options = parse({"--ws-origin", "https://scope.example", "--ws-port", "65535",
                                       "--ws-origin", "http://[::1]:8080"});

  const ServerOptions websocket = options.websocket.value_or(ServerOptions{});
  EXPECT_EQ(websocket.port, 65535);
  EXPECT_EQ(websocket.allowed_origins,
            (std::vector<std::string>{"https://scope.example", "http://[::1]:8080"}));
}

TEST(EngineOptionsTest, DefaultOriginsAreTheWebDisplaysDevServer) {
  EXPECT_EQ(ServerOptions{}.allowed_origins,
            (std::vector<std::string>{"http://localhost:5173", "http://127.0.0.1:5173"}));
}

TEST(EngineOptionsTest, ReadsAnIpv6Address) {
  EXPECT_EQ(parse({"--address", "::1"}).server.address, "::1");
}

// The usage text names the defaults and ranges WithoutOptionsListensOnLoopbackPort5025 and the
// bad-option messages pin.
TEST(EngineOptionsTest, UsageNamesTheDefaultsAndRanges) {
  const std::string usage = engine_usage();

  EXPECT_THAT(usage, HasSubstr("--address <ip>          Local IP address to listen on (default "
                               "127.0.0.1)"));
  EXPECT_THAT(usage, HasSubstr("--port <0-65535>        TCP port (default 5025)"));
  EXPECT_THAT(usage, HasSubstr("--ws-port <0-65535>     Also serve WebSocket"));
  EXPECT_THAT(usage, HasSubstr("--ws-origin <origin>    An Origin"));
  EXPECT_THAT(usage, HasSubstr("default, http://localhost:5173 and http://127.0.0.1:5173."));
  EXPECT_THAT(usage, HasSubstr("--idle-timeout <1-86400>"));
  EXPECT_THAT(usage, HasSubstr("(default 300)"));
  EXPECT_THAT(usage, HasSubstr("noise (default 0)"));
}

// The message is `const char*`, not std::string: g++-14 on aarch64 crashes (internal compiler
// error) instantiating gtest's parameter iterator for a parameter type that holds a std::string.
class BadEngineOptionsTest
    : public testing::TestWithParam<std::pair<std::vector<std::string_view>, const char*>> {};

TEST_P(BadEngineOptionsTest, AreRejectedWithAMessageNamingTheOption) {
  const auto& [arguments, message] = GetParam();

  EXPECT_THAT([&] { parse(arguments); },
              testing::ThrowsMessage<std::invalid_argument>(testing::StrEq(message)));
}

INSTANTIATE_TEST_SUITE_P(
    Options, BadEngineOptionsTest,
    testing::Values(
        std::pair{std::vector<std::string_view>{"--bogus"}, "unknown option '--bogus'"},
        std::pair{std::vector<std::string_view>{"5025"}, "unknown option '5025'"},
        std::pair{std::vector<std::string_view>{"--port"}, "--port needs a value"},
        std::pair{std::vector<std::string_view>{"--address"}, "--address needs a value"},
        std::pair{std::vector<std::string_view>{"--address", "localhost"},
                  "--address takes an IPv4 or IPv6 address, not 'localhost'"},
        std::pair{std::vector<std::string_view>{"--address", "999.1.1.1"},
                  "--address takes an IPv4 or IPv6 address, not '999.1.1.1'"},
        std::pair{std::vector<std::string_view>{"--address", ""},
                  "--address takes an IPv4 or IPv6 address, not ''"},
        std::pair{std::vector<std::string_view>{"--port", "65536"},
                  "--port takes a whole number from 0 to 65535, not '65536'"},
        std::pair{std::vector<std::string_view>{"--port", "-1"},
                  "--port takes a whole number from 0 to 65535, not '-1'"},
        std::pair{std::vector<std::string_view>{"--port", "50x"},
                  "--port takes a whole number from 0 to 65535, not '50x'"},
        std::pair{std::vector<std::string_view>{"--port", ""},
                  "--port takes a whole number from 0 to 65535, not ''"},
        std::pair{std::vector<std::string_view>{"--idle-timeout", "0"},
                  "--idle-timeout takes a whole number from 1 to 86400, not '0'"},
        std::pair{std::vector<std::string_view>{"--idle-timeout", "86401"},
                  "--idle-timeout takes a whole number from 1 to 86400, not '86401'"},
        std::pair{std::vector<std::string_view>{"--idle-timeout", "1.5"},
                  "--idle-timeout takes a whole number from 1 to 86400, not '1.5'"},
        std::pair{std::vector<std::string_view>{"--seed", "18446744073709551616"},
                  "--seed takes a whole number from 0 to 18446744073709551615, not "
                  "'18446744073709551616'"},
        std::pair{std::vector<std::string_view>{"--ws-port"}, "--ws-port needs a value"},
        std::pair{std::vector<std::string_view>{"--ws-port", "65536"},
                  "--ws-port takes a whole number from 0 to 65535, not '65536'"},
        std::pair{std::vector<std::string_view>{"--ws-origin"}, "--ws-origin needs a value"},
        std::pair{std::vector<std::string_view>{"--ws-origin", "http://localhost:5173"},
                  "--ws-origin needs --ws-port"}));

/// What `--ws-origin` says about an origin it refuses.
std::string bad_origin(std::string_view origin) {
  return "--ws-origin takes an origin such as http://localhost:5173 (lower case, no path), not '" +
         std::string(origin) + "'";
}

// An origin the server could never match is refused at start, not silently never matched.
class BadOriginTest : public testing::TestWithParam<std::string_view> {};

TEST_P(BadOriginTest, IsRejectedWithAMessageNamingTheOption) {
  const std::string_view origin = GetParam();

  EXPECT_THAT([&] { parse({"--ws-port", "0", "--ws-origin", origin}); },
              testing::ThrowsMessage<std::invalid_argument>(testing::StrEq(bad_origin(origin))));
}

INSTANTIATE_TEST_SUITE_P(Origins, BadOriginTest,
                         testing::Values("", "localhost:5173", "http://", "https://",
                                         "http://:", "http://-x", "http://localhost:5173/",
                                         "http://localhost:5173/app", "HTTP://localhost:5173",
                                         "http://LOCALHOST:5173", "http://localHost:5173",
                                         "ftp://localhost", "http:/localhost", "http://local host",
                                         "http://localhost:5173\n", "null", "*"));

}  // namespace
}  // namespace openscope

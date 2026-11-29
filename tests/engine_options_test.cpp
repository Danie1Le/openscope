#include "engine/engine_options.hpp"

#include <gmock/gmock.h>
#include <gtest/gtest.h>

#include <chrono>
#include <cstdint>
#include <format>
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

/// Why `--ws-origin` refuses an origin, as its message says it.
constexpr std::string_view kNotHttp = "it starts with http:// or https://";
constexpr std::string_view kNotAHost =
    "a host is a lower-case name, an IPv4 address or an IPv6 address in brackets";
constexpr std::string_view kNotAnIpv4Host = "an IPv4 host is four numbers from 0 to 255";
constexpr std::string_view kNotAnIpv6Host = "an IPv6 host is an address in brackets";
constexpr std::string_view kAfterTheHost = "only :port may follow the host, with no path";
constexpr std::string_view kNotAPort = "a port is a whole number from 1 to 65535";

/// An origin `--ws-origin` refuses and the problem its message names.
struct BadOrigin {
  std::string_view origin;
  std::string_view problem;
};

// An origin the server could never match, because a browser never sends it, is refused at start
// with the reason, not silently never matched.
class BadOriginTest : public testing::TestWithParam<BadOrigin> {};

TEST_P(BadOriginTest, IsRejectedWithAMessageNamingTheOptionAndTheProblem) {
  const auto& [origin, problem] = GetParam();

  EXPECT_THAT([&] { parse({"--ws-port", "0", "--ws-origin", origin}); },
              testing::ThrowsMessage<std::invalid_argument>(testing::AllOf(
                  testing::StartsWith("--ws-origin takes an origin as a browser sends it, such as "
                                      "http://localhost:5173 ("),
                  HasSubstr(problem), testing::EndsWith(std::format("), not '{}'", origin)))));
}

INSTANTIATE_TEST_SUITE_P(
    Origins, BadOriginTest,
    testing::Values(
        BadOrigin{"", kNotHttp}, BadOrigin{"localhost:5173", kNotHttp},
        BadOrigin{"HTTP://localhost:5173", kNotHttp}, BadOrigin{"ftp://localhost", kNotHttp},
        BadOrigin{"http:/localhost", kNotHttp}, BadOrigin{"null", kNotHttp},
        BadOrigin{"*", kNotHttp}, BadOrigin{"http://", kNotAHost}, BadOrigin{"https://", kNotAHost},
        BadOrigin{"http://:", kNotAPort}, BadOrigin{"http://:5173", kNotAHost},
        BadOrigin{"http://LOCALHOST:5173", kNotAHost},
        BadOrigin{"http://localHost:5173", kNotAHost}, BadOrigin{"http://local host", kNotAHost},
        BadOrigin{"http://localhost/", kNotAHost}, BadOrigin{"http://.localhost", kNotAHost},
        BadOrigin{"http://scope..example", kNotAHost}, BadOrigin{"http://localhost..", kNotAHost},
        BadOrigin{"http://a.b..", kNotAHost}, BadOrigin{"http://my%20host", kNotAHost},
        BadOrigin{"http://localhost:5173/", kAfterTheHost},
        BadOrigin{"http://localhost:5173/app", kAfterTheHost},
        BadOrigin{"http://a:b:c", kAfterTheHost}, BadOrigin{"http://[::1]x", kAfterTheHost},
        BadOrigin{"http://localhost:5173\n", kNotAPort}, BadOrigin{"http://localhost:0", kNotAPort},
        BadOrigin{"http://localhost:65536", kNotAPort},
        BadOrigin{"http://localhost:05173", kNotAPort},
        BadOrigin{"http://localhost:+80", kNotAPort},
        // A browser leaves out the scheme's default port (RFC 6454, 6.2).
        BadOrigin{"http://localhost:80", "a browser leaves out the default port 80"},
        BadOrigin{"https://scope.example:443", "a browser leaves out the default port 443"},
        BadOrigin{"http://1.2.3.4.5", kNotAnIpv4Host},
        BadOrigin{"http://256.0.0.1", kNotAnIpv4Host}, BadOrigin{"http://127.1", kNotAnIpv4Host},
        BadOrigin{"http://example.123", kNotAnIpv4Host}, BadOrigin{"http://[::1", kNotAnIpv6Host},
        BadOrigin{"http://[]", kNotAnIpv6Host}, BadOrigin{"http://[::g]", kNotAnIpv6Host},
        BadOrigin{"http://[::1.2.3]", kNotAnIpv6Host},
        BadOrigin{"http://[FE80::1]", kNotAnIpv6Host},
        // What a browser writes as 1.2.3.4, 0.0.0.123 and 127.0.0.1, or refuses.
        BadOrigin{"http://1.2.3.4.", kNotAnIpv4Host}, BadOrigin{"http://123", kNotAnIpv4Host},
        BadOrigin{"http://0x7f.0.0.1", kNotAnIpv4Host}, BadOrigin{"http://x.0x1", kNotAnIpv4Host},
        BadOrigin{"http://x.09", kNotAnIpv4Host},
        // A browser writes an IPv6 address in its shortest form (::1, ::ffff:7f00:1, 1::3,
        // 1:0:0:2::3) and refuses a zone.
        BadOrigin{"http://[0:0:0:0:0:0:0:1]:8080", kNotAnIpv6Host},
        BadOrigin{"http://[::ffff:127.0.0.1]:8080", kNotAnIpv6Host},
        BadOrigin{"http://[::0001]", kNotAnIpv6Host},
        BadOrigin{"http://[1:0::0:3]", kNotAnIpv6Host},
        BadOrigin{"http://[1:0:0:2:0:0:0:3]", kNotAnIpv6Host},
        BadOrigin{"http://[fe80::1%eth0]", kNotAnIpv6Host}));

// Origins a browser does send are taken as they are.
class GoodOriginTest : public testing::TestWithParam<std::string_view> {};

TEST_P(GoodOriginTest, IsAllowed) {
  const std::string_view origin = GetParam();

  const EngineOptions options = parse({"--ws-port", "0", "--ws-origin", origin});

  EXPECT_EQ(options.websocket.value_or(ServerOptions{}).allowed_origins,
            std::vector<std::string>{std::string(origin)});
}

INSTANTIATE_TEST_SUITE_P(
    Origins, GoodOriginTest,
    testing::Values("http://localhost:5173", "https://scope.example", "http://127.0.0.1:8080",
                    "http://[::1]:5173", "https://[fe80::1]", "http://scope-1.example.org",
                    "http://localhost:443", "https://localhost:80", "http://localhost:65535",
                    "http://-x", "http://x-", "http://localhost.:5173", "http://a.b.",
                    "http://my_host:5173", "http://a_b.c_d", "http://[::ffff:7f00:1]:8080",
                    "http://[1::]", "http://[0:1::]", "http://[1:0:0:1::]",
                    "http://[2001:db8::1:0:0:1]"));

}  // namespace
}  // namespace openscope

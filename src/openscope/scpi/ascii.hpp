#pragma once

#include <string>
#include <string_view>

/// ASCII character classes and case mapping for SCPI text. They never consult the C locale, so a
/// header or keyword parses the same way on every host. The parser and the command tree share
/// them so each class is written once.
namespace openscope::scpi::ascii {

/// `A` to `Z`.
constexpr bool is_upper(char c) { return c >= 'A' && c <= 'Z'; }
/// `a` to `z`.
constexpr bool is_lower(char c) { return c >= 'a' && c <= 'z'; }
/// An ASCII letter of either case.
constexpr bool is_letter(char c) { return is_upper(c) || is_lower(c); }
/// `0` to `9`.
constexpr bool is_digit(char c) { return c >= '0' && c <= '9'; }
/// The parser's white space: any byte from 0x00 to 0x20.
constexpr bool is_space(char c) { return static_cast<unsigned char>(c) <= 0x20; }
/// Ordinary text: printable ASCII, a space or a tab.
constexpr bool is_text(char c) { return c == '\t' || (c >= ' ' && c <= '~'); }

/// Upper-cases ASCII letters only; every other byte passes through unchanged. Headers, keywords
/// and suffixes are compared upper-cased.
inline std::string to_upper(std::string_view text) {
  std::string upper(text);
  for (char& c : upper) {
    if (is_lower(c)) {
      c = static_cast<char>(c - 'a' + 'A');
    }
  }
  return upper;
}

}  // namespace openscope::scpi::ascii

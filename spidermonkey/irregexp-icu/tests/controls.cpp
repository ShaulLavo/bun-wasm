#include "../property_data.h"
#include "../ucd.h"
#include "unicode/uniset.h"
#include "unicode/usetiter.h"
#include "unicode/utf16.h"
#include <cstdio>
#include <cstdlib>
#include <cstring>

extern "C" void bunsm_icu_fail_after(int32_t);
namespace {
void require(bool value, const char *name) {
  if (value)
    return;
  std::fprintf(stderr, "Unicode adapter control failed: %s\n", name);
  std::abort();
}
void invalid_inputs() {
  require(u_getPropertyEnum(nullptr) == UCHAR_INVALID_CODE &&
              u_getPropertyEnum("NotAProperty") == UCHAR_INVALID_CODE,
          "null and unknown property names");
  icu::UnicodeSet set;
  UErrorCode status = U_ZERO_ERROR;
  set.applyIntPropertyValue(static_cast<UProperty>(-1), 1, status);
  require(status == U_ILLEGAL_ARGUMENT_ERROR, "unknown property");
  status = U_ZERO_ERROR;
  set.applyIntPropertyValue(UCHAR_ID_START, 4, status);
  require(status == U_ILLEGAL_ARGUMENT_ERROR, "unknown binary value");
  status = U_ZERO_ERROR;
  set.applyIntPropertyValue(UCHAR_SCRIPT, 0xffff, status);
  require(status == U_ILLEGAL_ARGUMENT_ERROR, "unknown script value");
  for (int32_t property = 66; property <= 71; ++property) {
    status = U_ZERO_ERROR;
    set.applyIntPropertyValue(static_cast<UProperty>(property), 1, status);
    require(status == U_ILLEGAL_ARGUMENT_ERROR, "deferred U2 rejects");
  }
}
void empty_and_string_sets() {
  UErrorCode status = U_ZERO_ERROR;
  icu::UnicodeSet empty;
  // A zero general-category mask is valid and empty, unlike an unknown enum.
  empty.applyIntPropertyValue(UCHAR_GENERAL_CATEGORY_MASK, 0, status);
  require(U_SUCCESS(status) && empty.isEmpty(), "valid empty");
  empty.complement();
  require(empty.size() == 0x110000 && empty.contains(0xd800) &&
              empty.contains(0x10ffff),
          "empty complement");
  empty.complement();
  require(empty.isEmpty(), "Any complement is empty");
  icu::UnicodeSet strings;
  strings.applyIntPropertyValue(UCHAR_BASIC_EMOJI, 1, status);
  require(U_SUCCESS(status) && strings.hasStrings(),
          "real Basic_Emoji strings");
  strings.remove(0, UCHAR_MAX_VALUE);
  require(strings.getRangeCount() == 0 && strings.hasStrings() &&
              !strings.isEmpty(),
          "valid string-only");
  icu::UnicodeSetIterator iterator(strings);
  iterator.skipToStrings();
  bool heart = false;
  while (iterator.next()) {
    const auto &string = iterator.getString();
    const auto *units = string.getBuffer();
    heart |= string.length() == 2 && units[0] == 0x2764 && units[1] == 0xfe0f;
  }
  require(heart, "heart plus variation selector");
  icu::UnicodeSet kept(strings);
  kept.retainAll(strings);
  require(kept.containsAll(strings), "string intersection");
  kept.removeAll(strings);
  require(kept.isEmpty(), "string subtraction");
}
void set_operations() {
  icu::UnicodeSet left(1, 3);
  left.add(5, 7).add(4).add(0);
  require(left.getRangeCount() == 1 && left.size() == 8, "range coalescing");
  left.remove(2, 5);
  require(left.getRangeCount() == 2 && left.contains(1) && !left.contains(2),
          "range split");
  icu::UnicodeSet right(0, 1);
  require(left.containsAll(right) && !left.containsNone(right), "containment");
  left.retainAll(icu::UnicodeSet(1, 6));
  require(left.size() == 2 && left.contains(1) && left.contains(6),
          "intersection");
  left.removeAll(left);
  require(left.isEmpty(), "self subtraction");
  left.add('k').closeOver(USET_SIMPLE_CASE_INSENSITIVE);
  require(left.contains('K') && left.contains(0x212a), "Kelvin closure");
  require(!left.contains(0x130) && u_foldCase(0x130, 0) == 0x130,
          "non-Turkic fold");
  const char16_t units[] = {0xd801, 0xdc00, 0xd800, 'a', 0xdc00};
  int32_t index = 0;
  UChar32 cp = 0;
  U16_NEXT(units, index, 5, cp);
  require(cp == 0x10400 && index == 2, "UTF16 pair");
  U16_NEXT(units, index, 5, cp);
  require(cp == 0xd800 && index == 3, "UTF16 unpaired lead");
}
void aliases() {
  size_t count = 0;
  for (const auto &info : bun_properties) {
    require(u_getPropertyEnum(info.name) == info.property,
            "long property alias");
    require(u_getPropertyEnum(info.short_name) == info.property,
            "short property alias");
    require(bunsm_icu_is_exact_property_alias(info.name, info.property),
            "exact property alias");
    if (info.property < UCHAR_BASIC_EMOJI) {
      UErrorCode status = U_ZERO_ERROR;
      icu::UnicodeSet set;
      set.applyIntPropertyValue(info.property, 1, status);
      require(U_SUCCESS(status), "all 50 binary property backends");
    }
    ++count;
  }
  require(count == 60, "all supported property names");
  require(u_getPropertyEnum("id_start") == -1 &&
              u_getPropertyEnum("Block") == -1,
          "unsupported and loose names");
  require(u_getPropertyValueEnum(UCHAR_SCRIPT, "Greek_") == -1,
          "loose script value");
  require(u_getPropertyValueEnum(UCHAR_GENERAL_CATEGORY_MASK, "lu") == -1,
          "loose gc value");
  require(bunsm_icu_is_exact_property_value_alias(
              "digit", UCHAR_GENERAL_CATEGORY_MASK, 1 << 9),
          "extra gc alias");
}
} // namespace
extern "C" int bunsm_icu_host_controls() {
  invalid_inputs();
  empty_and_string_sets();
  set_operations();
  aliases();
  return 4;
}
extern "C" void bunsm_icu_host_oom() {
  bunsm_icu_fail_after(0);
  icu::UnicodeSet set;
  set.add(1);
  std::abort();
}
extern "C" int32_t bunsm_icu_alias_value(int32_t property, const char *name) {
  return u_getPropertyValueEnum(static_cast<UProperty>(property), name);
}
extern "C" void js_irregexp_add_range_to_zone_list(void *list, void *zone,
                                                   uint32_t first,
                                                   uint32_t last) {
  auto callback = *static_cast<BunRangeSink *>(zone);
  callback(list, first, last);
}

#include <openssl/err.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>

#include <array>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace {

constexpr size_t kBioCapacity = 16 * 1024;
constexpr size_t kFrameLimit = 64 * 1024;

BIO* g_network = nullptr;

[[noreturn]] void fail(const char* message, int code = 2) {
  std::fprintf(stderr, "tls-probe error=%s\n", message);
  std::exit(code);
}

bool read_all(void* out, size_t size) {
  auto* bytes = static_cast<unsigned char*>(out);
  while (size != 0) {
    const size_t count = std::fread(bytes, 1, size, stdin);
    if (count == 0) return false;
    bytes += count;
    size -= count;
  }
  return true;
}

void write_all(const void* input, size_t size) {
  if (size != 0 && std::fwrite(input, 1, size, stdout) != size) fail("stdout");
  if (std::fflush(stdout) != 0) fail("stdout-flush");
}

void emit_frame(const unsigned char* data, size_t size) {
  if (size > kFrameLimit) fail("frame-too-large");
  std::array<unsigned char, 4> header = {
      static_cast<unsigned char>((size >> 24) & 0xff),
      static_cast<unsigned char>((size >> 16) & 0xff),
      static_cast<unsigned char>((size >> 8) & 0xff),
      static_cast<unsigned char>(size & 0xff),
  };
  write_all(header.data(), header.size());
  write_all(data, size);
}

void drain_network() {
  std::array<unsigned char, kFrameLimit> buffer{};
  while (BIO_ctrl_pending(g_network) != 0) {
    const int count = BIO_read(g_network, buffer.data(), buffer.size());
    if (count <= 0) fail("bio-read");
    emit_frame(buffer.data(), static_cast<size_t>(count));
  }
}

int ssl_error(SSL* ssl, int result) {
  const int error = SSL_get_error(ssl, result);
  if (error == SSL_ERROR_SSL) {
    const unsigned long detail = ERR_get_error();
    std::fprintf(stderr, "tls-probe verify-error=%d detail=%lu\n", error, detail);
  }
  return error;
}

bool make_alpn(const char* value, std::vector<unsigned char>& out) {
  if (value == nullptr || *value == '\0') return true;
  std::string list(value);
  size_t start = 0;
  while (start < list.size()) {
    const size_t end = list.find(',', start);
    const size_t length = end == std::string::npos ? list.size() - start : end - start;
    if (length == 0 || length > 255) return false;
    out.push_back(static_cast<unsigned char>(length));
    out.insert(out.end(), list.begin() + static_cast<ptrdiff_t>(start),
               list.begin() + static_cast<ptrdiff_t>(start + length));
    if (end == std::string::npos) break;
    start = end + 1;
  }
  return true;
}

bool drive(SSL* ssl, bool& handshake_done, bool& application_sent,
           bool& close_seen, std::string& response) {
  for (;;) {
    if (!handshake_done) {
      const int result = SSL_do_handshake(ssl);
      drain_network();
      if (result == 1) {
        handshake_done = true;
        const unsigned char* alpn = nullptr;
        unsigned alpn_length = 0;
        SSL_get0_alpn_selected(ssl, &alpn, &alpn_length);
        std::string selected(reinterpret_cast<const char*>(alpn), alpn_length);
        std::fprintf(stderr, "tls-probe handshake version=%s alpn=%s\n",
                     SSL_get_version(ssl), selected.c_str());
      } else {
        const int error = ssl_error(ssl, result);
        if (error == SSL_ERROR_WANT_READ || error == SSL_ERROR_WANT_WRITE) return true;
        return false;
      }
    }

    if (!application_sent) {
      constexpr char request[] = "tls-probe-payload";
      const int result = SSL_write(ssl, request, sizeof(request) - 1);
      drain_network();
      if (result <= 0) {
        const int error = ssl_error(ssl, result);
        if (error == SSL_ERROR_WANT_READ || error == SSL_ERROR_WANT_WRITE) return true;
        return false;
      }
      application_sent = true;
    }

    std::array<char, 1024> buffer{};
    const int result = SSL_read(ssl, buffer.data(), buffer.size());
    if (result > 0) {
      response.append(buffer.data(), static_cast<size_t>(result));
      continue;
    }
    const int error = ssl_error(ssl, result);
    if (error == SSL_ERROR_WANT_READ || error == SSL_ERROR_WANT_WRITE) return true;
    if (error == SSL_ERROR_ZERO_RETURN) {
      close_seen = true;
      const int shutdown = SSL_shutdown(ssl);
      drain_network();
      if (shutdown < 0 && ssl_error(ssl, shutdown) != SSL_ERROR_WANT_READ) return false;
      emit_frame(nullptr, 0);
      return true;
    }
    return false;
  }
}

bool read_frame(std::vector<unsigned char>& frame) {
  std::array<unsigned char, 4> header{};
  if (!read_all(header.data(), header.size())) return false;
  const size_t size = (static_cast<size_t>(header[0]) << 24) |
                      (static_cast<size_t>(header[1]) << 16) |
                      (static_cast<size_t>(header[2]) << 8) | header[3];
  if (size > kFrameLimit) fail("incoming-frame-too-large");
  frame.resize(size);
  return size == 0 || read_all(frame.data(), size);
}

}  // namespace

#if defined(TLS_PROBE_FAIL_ENTROPY)
extern "C" int getentropy(void*, size_t) {
  errno = EIO;
  return -1;
}
#endif

int main(int argc, char** argv) {
  std::setvbuf(stdin, nullptr, _IONBF, 0);
  std::setvbuf(stdout, nullptr, _IONBF, 0);
  const char* ca_file = nullptr;
  const char* server_name = "tls-probe.test";
  const char* alpn_value = "probe/1,http/1.1";
  const char* version = "1.3";
  bool expect_failure = false;
  for (int index = 1; index < argc; index += 1) {
    if (std::strcmp(argv[index], "--ca") == 0 && index + 1 < argc) ca_file = argv[++index];
    else if (std::strcmp(argv[index], "--name") == 0 && index + 1 < argc) server_name = argv[++index];
    else if (std::strcmp(argv[index], "--alpn") == 0 && index + 1 < argc) alpn_value = argv[++index];
    else if (std::strcmp(argv[index], "--version") == 0 && index + 1 < argc) version = argv[++index];
    else if (std::strcmp(argv[index], "--expect-failure") == 0) expect_failure = true;
    else fail("arguments");
  }
  if (ca_file == nullptr) fail("missing-ca");

  SSL_CTX* context = SSL_CTX_new(TLS_client_method());
  if (context == nullptr) fail("ctx");
  SSL_CTX_set_verify(context, SSL_VERIFY_PEER, nullptr);
  if (SSL_CTX_load_verify_locations(context, ca_file, nullptr) != 1) fail("ca");
  const uint16_t minimum = std::strcmp(version, "1.2") == 0 ? TLS1_2_VERSION : TLS1_3_VERSION;
  if (SSL_CTX_set_min_proto_version(context, minimum) != 1 ||
      SSL_CTX_set_max_proto_version(context, minimum) != 1) fail("version");
  SSL* ssl = SSL_new(context);
  if (ssl == nullptr) fail("ssl");
  if (SSL_set_tlsext_host_name(ssl, server_name) != 1 || SSL_set1_host(ssl, server_name) != 1) fail("hostname");
  std::vector<unsigned char> alpn;
  if (!make_alpn(alpn_value, alpn) || SSL_set_alpn_protos(ssl, alpn.data(), alpn.size()) != 0) fail("alpn");
  BIO* inside = nullptr;
  if (BIO_new_bio_pair(&inside, kBioCapacity, &g_network, kBioCapacity) != 1) fail("bio-pair");
  SSL_set_bio(ssl, inside, inside);
  SSL_set_connect_state(ssl);

  bool handshake_done = false;
  bool application_sent = false;
  bool close_seen = false;
  std::string response;
  const bool initial_ok = drive(ssl, handshake_done, application_sent, close_seen, response);
  if (!initial_ok && !expect_failure) fail("handshake");
  if (!initial_ok && expect_failure) {
    std::fprintf(stderr, "tls-probe expected-rejection\n");
    SSL_free(ssl);
    SSL_CTX_free(context);
    return 0;
  }

  std::vector<unsigned char> frame;
  while (!close_seen) {
    if (!read_frame(frame)) fail("stdin-eof");
    if (frame.empty()) {
      BIO_shutdown_wr(g_network);
    } else {
      size_t offset = 0;
      while (offset < frame.size()) {
        const int written = BIO_write(g_network, frame.data() + offset, frame.size() - offset);
        if (written <= 0) fail("bio-write");
        offset += static_cast<size_t>(written);
      }
    }
    if (!drive(ssl, handshake_done, application_sent, close_seen, response)) {
      if (expect_failure) {
        std::fprintf(stderr, "tls-probe expected-rejection\n");
        SSL_free(ssl);
        SSL_CTX_free(context);
        return 0;
      }
      fail("tls-drive");
    }
  }
  if (response != "tls-probe-payload") fail("payload");
  std::fprintf(stderr, "tls-probe success version=%s response=%s close-notify=ok\n",
               SSL_get_version(ssl), response.c_str());
  SSL_free(ssl);
  SSL_CTX_free(context);
  return 0;
}

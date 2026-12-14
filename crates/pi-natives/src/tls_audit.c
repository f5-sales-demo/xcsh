#include <openssl/ssl.h>
#include <openssl/x509v3.h>

struct xcsh_tls_messages {
    unsigned char certificate_requested;
    unsigned char fatal_alert;
};

static void audit_message(int outgoing, int version, int type, const void *data,
                          size_t length, SSL *ssl, void *arg) {
    (void)version;
    (void)ssl;
    struct xcsh_tls_messages *messages = arg;
    const unsigned char *bytes = data;
    if (outgoing || !messages || !length)
        return;
    if (type == SSL3_RT_HANDSHAKE && bytes[0] == SSL3_MT_CERTIFICATE_REQUEST)
        messages->certificate_requested = 1;
    if (type == SSL3_RT_ALERT && length == 2 && bytes[0] == SSL3_AL_FATAL)
        messages->fatal_alert = bytes[1];
}

void xcsh_tls_observe_messages(SSL *ssl, struct xcsh_tls_messages *messages) {
    SSL_set_msg_callback_arg(ssl, messages);
    SSL_set_msg_callback(ssl, audit_message);
}

const char *xcsh_tls_negotiated_group(SSL *ssl) {
    int group = SSL_get_negotiated_group(ssl);
    return group > 0 ? SSL_group_to_name(ssl, group) : NULL;
}

void xcsh_tls_limit_chain(SSL_CTX *ctx) {
    SSL_CTX_set_max_cert_list(ctx, 256 * 1024);
}

int xcsh_tls_server_purpose(X509 *cert) {
    return X509_check_purpose(cert, X509_PURPOSE_SSL_SERVER, 0);
}

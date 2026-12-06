# Cryptography

Server credentials use a versioned PQBox XChaCha20-Poly1305 record and a
domain-separated authenticated row context. The previous key derivation and
fingerprint are preserved to keep the existing database readable. AES-GCM v1
is read only; provider rows are upgraded after authenticated decryption and
a conditional database write. Local model tokens are upgraded on their next
explicit save, without invalidating old ciphertext.

The browser edition uses a separate versioned PQBox ciphertext with a random
256-bit IndexedDB key, and retains the old non-extractable key only for w1
read compatibility. Browser keys are not a defense against same-origin script
execution or a full profile copy. HTTPS and provider authentication remain
standard protocols.

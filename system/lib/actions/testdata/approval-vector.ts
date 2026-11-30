/** A fixed signed decision (public key only) so the wire format cannot drift unnoticed. */
export const approvalVector = {
  publicKeyPem:
    '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAcum4pw8Kuhpw5oY4HaXwB7j9iCLagKMiKFU2FDpLJ5g=\n-----END PUBLIC KEY-----\n',
  decision: {
    id: 7,
    decision: 'approve',
    hash: 'a3f1c9d2e47b085613fa9c0d2b7e4581c6d93a0f5e128b74d0c6a91f3e5b2d78',
    at: '2026-01-02T03:04:05.000Z',
  },
  message:
    'robin-approval-v1\n7\napprove\na3f1c9d2e47b085613fa9c0d2b7e4581c6d93a0f5e128b74d0c6a91f3e5b2d78\n2026-01-02T03:04:05.000Z',
  sig: 'gB42mQExlTzJIgVFBwaeGMtZE+jJg7FWtu6O+UOMVY3eaJhMaFbZjmMtwssnmMaDlPKmYa4B+ZLrd+eJSoAjCQ==',
} as const;

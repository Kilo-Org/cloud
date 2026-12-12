/**
 * Deterministic fixtures for the SSH signing tests. The private key is a test
 * key generated with `ssh-keygen -t ed25519`; it protects nothing. The expected
 * signature is the exact SSHSIG that `signGitCommitSshSig` produces for
 * {@link TEST_COMMIT_BYTES}; the Node test proves it with real
 * `ssh-keygen -Y verify`, and the workerd test asserts the runtime produces the
 * same bytes.
 */
const OPENSSH_PRIVATE_KEY_ARMOR_BEGIN = ['-----BEGIN OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');
const OPENSSH_PRIVATE_KEY_ARMOR_END = ['-----END OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');

export const TEST_SIGNING_PRIVATE_KEY_PEM = `${OPENSSH_PRIVATE_KEY_ARMOR_BEGIN}
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACCuTvSvL5+qriQlEAkuzRLO0mKkjeQ05Nvw2GpYtlqBhwAAAIgJaAW1CWgF
tQAAAAtzc2gtZWQyNTUxOQAAACCuTvSvL5+qriQlEAkuzRLO0mKkjeQ05Nvw2GpYtlqBhw
AAAED+Av/PQ/F780sl2qZ+wervaQX9+4XnAud0gkPWdJfAxK5O9K8vn6quJCUQCS7NEs7S
YqSN5DTk2/DYali2WoGHAAAAAAECAwQF
${OPENSSH_PRIVATE_KEY_ARMOR_END}
`;

export const TEST_SIGNING_PUBLIC_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK5O9K8vn6quJCUQCS7NEs7SYqSN5DTk2/DYali2WoGH';

export const TEST_COMMIT_EMAIL = '1+octocat@users.noreply.github.com';
export const TEST_COMMIT_TIMESTAMP = 1765200000;

const TEST_COMMIT_HEADER = [
  'tree 0123456789abcdef0123456789abcdef01234567',
  'parent 89abcdef0123456789abcdef0123456789abcdef',
  'author Example Person <person@example.com> 1765200000 +0000',
  `committer Example Person <${TEST_COMMIT_EMAIL}> 1765200000 +0000`,
  'encoding UTF-8',
  '',
  '',
].join('\n');

/** A commit whose body is deliberately not valid UTF-8 and includes a NUL byte. */
export const TEST_COMMIT_BYTES = new Uint8Array([
  ...new TextEncoder().encode(TEST_COMMIT_HEADER),
  0xff,
  0xfe,
  0x00,
  0x0a,
  0x63,
  0xc3,
  0x28,
  0x0a,
]);

export const TEST_EXPECTED_SSHSIG = `-----BEGIN SSH SIGNATURE-----
U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAgrk70ry+fqq4kJRAJLs0SztJipI
3kNOTb8NhqWLZagYcAAAADZ2l0AAAAAAAAAAZzaGE1MTIAAABTAAAAC3NzaC1lZDI1NTE5
AAAAQBzax/Udx+3Uc7V1fk9A23pLUsMfum4E9KFtPkQdrhuwm7oJCDDZz3SpKChC64JZB7
Q3thEQg4UtFhA6dBkmJgg=
-----END SSH SIGNATURE-----
`;

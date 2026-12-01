import copy
import io
import json
import runpy
import stat
import unittest
from pathlib import Path
from zipfile import ZipFile, ZipInfo

PUBLISHER = runpy.run_path(str(Path(__file__).with_name('catalog-pr-publish.py')))
CATALOG = PUBLISHER['CATALOG']
SKILL = PUBLISHER['SKILL']
REPO_ID = PUBLISHER['REPO_ID']
SHA = 'a' * 40
BASE_SHA = 'b' * 40
MERGE_SHA = 'd' * 40


def archive(result, filename='result.json', file_type=stat.S_IFREG):
    buffer = io.BytesIO()
    entry = ZipInfo(filename)
    entry.create_system = 3
    entry.external_attr = (file_type | 0o600) << 16
    with ZipFile(buffer, 'w') as content:
        content.writestr(entry, json.dumps(result))
    return buffer.getvalue()


class CatalogPublisherTests(unittest.TestCase):
    def setUp(self):
        base = {'ref': 'main', 'sha': 'e' * 40}  # Event and PR metadata can lag the tested base ref.
        self.event = {'action': 'completed', 'workflow_run': {
            'id': 10001, 'run_attempt': 2, 'event': 'pull_request', 'status': 'completed',
            'conclusion': 'failure', 'path': PUBLISHER['WORKFLOW_PATH'], 'workflow_id': 123,
            'repository': {'id': REPO_ID}, 'head_repository': {'id': REPO_ID},
            'head_branch': 'topic/catalog', 'head_sha': SHA,
            'pull_requests': [{'number': 42, 'base': copy.copy(base), 'head': {'sha': SHA}}],
        }}
        self.pull = {
            'number': 42, 'state': 'open', 'merge_commit_sha': MERGE_SHA,
            'base': {**base, 'repo': {'id': REPO_ID, 'default_branch': 'main'}},
            'head': {'ref': 'topic/catalog', 'sha': SHA, 'repo': {'id': REPO_ID}},
        }
        self.result = {'pr': 42, 'kind': 'drift', 'baseRef': base['ref'], 'mergeSha': MERGE_SHA,
                       'baseSha': BASE_SHA, 'headSha': SHA,
                       'files': {CATALOG: '{}', SKILL: 'valid content'}}
        self.merge = {'sha': MERGE_SHA, 'parents': [{'sha': BASE_SHA}, {'sha': SHA}]}
        self.base_tip = BASE_SHA
        self.zip = None
        self.branch = {'protected': False, 'commit': {'sha': SHA}}
        self.workflow_id = 123
        self.artifact_created_at = '2026-12-01T16:00:05Z'
        self.calls = []
        self.commit_response = {'data': {'createCommitOnBranch': {'commit': {'oid': 'b' * 40}}}}

    def api(self, path, payload=None):
        self.calls.append((path, payload))
        if path.endswith('/actions/workflows/kilo-mcp-catalog.yml'):
            response = {'id': self.workflow_id, 'path': PUBLISHER['WORKFLOW_PATH']}
        elif path.endswith('/actions/runs/10001/artifacts?name=catalog-pr-result-2'):
            response = {'total_count': 1, 'artifacts': [{
                'name': 'catalog-pr-result-2', 'id': 10002, 'expired': False, 'size_in_bytes': 500,
                'created_at': self.artifact_created_at,
            }]}
        elif path.endswith('/actions/runs/10001/attempts/2'):
            response = {**self.event['workflow_run'], 'run_started_at': '2026-12-01T16:00:00Z'}
        elif path.endswith('/actions/artifacts/10002/zip'):
            return self.zip if self.zip is not None else archive(self.result)
        elif path.endswith('/pulls/42'):
            response = self.pull
        elif path.endswith(f'/git/commits/{MERGE_SHA}'):
            response = self.merge
        elif path.endswith(('/git/ref/heads/main', '/git/ref/heads/topic%2Fpredecessor')):
            response = {'ref': f'refs/heads/{self.pull["base"]["ref"]}',
                        'object': {'type': 'commit', 'sha': self.base_tip}}
        elif path.endswith('/branches/topic%2Fcatalog'):
            response = self.branch
        elif path == 'graphql':
            response = self.commit_response
        elif path.endswith('/issues/42/comments'):
            response = {'id': 10003}
        else:
            self.fail('Unexpected provider request')
        return json.dumps(response).encode()

    def writes(self):
        return [(path, body) for path, body in self.calls if body is not None]

    def publish(self, mode='commit'):
        return PUBLISHER['publish'](self.event, mode, self.api)

    def use_fork(self):
        self.event['workflow_run']['head_repository']['id'] = 114
        self.event['workflow_run']['pull_requests'] = []
        self.pull['head']['repo']['id'] = 114
        del self.result['files']

    def test_commits_only_two_allowed_files_at_the_verified_exact_head(self):
        self.publish()
        [(path, payload)] = self.writes()
        self.assertEqual(path, 'graphql')
        command = payload['variables']['input']
        self.assertEqual(command['expectedHeadOid'], SHA)
        self.assertEqual(command['branch'], {
            'repositoryNameWithOwner': 'Kilo-Org/cloud', 'branchName': 'topic/catalog',
        })
        self.assertEqual([item['path'] for item in command['fileChanges']['additions']], [CATALOG, SKILL])
        self.assertNotIn('deletions', command['fileChanges'])

    def test_stacked_pr_targets_its_validated_nondefault_base(self):
        self.pull['base']['ref'] = 'topic/predecessor'
        self.result['baseRef'] = 'topic/predecessor'
        self.event['workflow_run']['pull_requests'][0]['base']['ref'] = 'topic/predecessor'
        self.publish()
        self.assertEqual(len(self.writes()), 1)

    def test_advanced_base_ref_is_skipped_even_if_pr_snapshot_still_names_tested_base(self):
        self.pull['base']['sha'] = BASE_SHA
        self.event['workflow_run']['pull_requests'][0]['base']['sha'] = BASE_SHA
        self.base_tip = 'c' * 40
        self.publish()
        self.assertTrue(any(path.endswith('/git/ref/heads/main') for path, _ in self.calls))
        self.assertEqual(self.writes(), [])

    def test_pr_retarget_or_rebuilt_merge_is_skipped(self):
        for target, field in [(self.pull['base'], 'ref'), (self.pull, 'merge_commit_sha')]:
            with self.subTest(field=field):
                old = target[field]
                target[field] = 'f' * 40
                self.publish()
                target[field] = old
                self.assertEqual(self.writes(), [])

    def test_rejects_mismatch_with_real_merge_parents(self):
        for parent_index in (0, 1):
            with self.subTest(parent=parent_index):
                real_parent = self.merge['parents'][parent_index]
                old = real_parent['sha']
                real_parent['sha'] = 'f' * 40
                with self.assertRaisesRegex(ValueError, 'real tested merge parents'):
                    self.publish()
                real_parent['sha'] = old
                self.assertEqual(self.writes(), [])

    def test_default_branch_cannot_be_the_catalog_write_target(self):
        self.pull['base']['ref'] = 'other-branch'
        self.pull['head']['ref'] = 'main'
        self.event['workflow_run']['head_branch'] = 'main'
        with self.assertRaisesRegex(ValueError, 'current PR'):
            self.publish()
        self.assertEqual(self.writes(), [])

    def test_fork_can_only_receive_a_fixed_comment_for_its_exact_run(self):
        self.use_fork()
        self.publish()
        self.assertEqual(self.calls, [])
        self.publish('comment')
        [(path, payload)] = self.writes()
        self.assertTrue(path.endswith('/issues/42/comments'))
        self.assertIn('catalog.patch', payload['body'])
        self.assertIn('/actions/runs/10001/attempts/2', payload['body'])

    def test_wrong_event_or_success_stops_before_provider_access(self):
        valid = copy.deepcopy(self.event)
        for key, value in [('event', 'push'), ('conclusion', 'success'), ('path', 'other.yml')]:
            with self.subTest(key=key):
                self.event = copy.deepcopy(valid)
                self.event['workflow_run'][key] = value
                self.publish()
                self.assertEqual(self.calls, [])

    def test_wrong_registered_workflow_has_no_artifact_or_write_access(self):
        self.workflow_id = 456
        with self.assertRaisesRegex(ValueError, 'workflow identity'):
            self.publish()
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.writes(), [])

    def test_an_earlier_attempt_cannot_reuse_the_result_name(self):
        self.artifact_created_at = '2026-12-01T15:59:59Z'
        with self.assertRaisesRegex(ValueError, 'artifact metadata'):
            self.publish()
        self.assertFalse(any(path.endswith('/zip') for path, _ in self.calls))
        self.assertEqual(self.writes(), [])

    def test_refuses_a_stale_pr_or_protected_head_before_writing(self):
        valid = copy.deepcopy(self.pull)
        for field, value in [('sha', 'c' * 40), ('ref', 'another/topic'), ('repo', {'id': 123})]:
            with self.subTest(field=field):
                self.pull = copy.deepcopy(valid)
                self.pull['head'][field] = value
                with self.assertRaisesRegex(ValueError, 'current PR'):
                    self.publish()
                self.assertEqual(self.writes(), [])
        self.pull = valid
        self.branch['protected'] = True
        with self.assertRaisesRegex(ValueError, 'unprotected branch'):
            self.publish()
        self.assertEqual(self.writes(), [])

    def test_unassociated_same_repo_pr_cannot_receive_a_commit(self):
        self.event['workflow_run']['pull_requests'] = [{'number': 43}]
        with self.assertRaisesRegex(ValueError, 'associated'):
            self.publish()
        self.assertEqual(self.writes(), [])

    def test_rejects_unexpected_path_symlink_and_oversized_output(self):
        for bad_zip in [archive(self.result, '../../result.json'), archive(self.result, file_type=stat.S_IFLNK)]:
            with self.subTest():
                self.zip = bad_zip
                with self.assertRaisesRegex(ValueError, 'unexpected entry'):
                    self.publish()
                self.assertEqual(self.writes(), [])
        self.zip = None
        self.result['files']['extra.yml'] = 'extra'
        with self.assertRaisesRegex(ValueError, 'unexpected output files'):
            self.publish()
        del self.result['files']['extra.yml']
        self.result['files'][SKILL] = 'x' * 128_001
        with self.assertRaisesRegex(ValueError, 'output exceeds'):
            self.publish()
        self.assertEqual(self.writes(), [])

    def test_fork_payload_cannot_supply_comment_text(self):
        self.use_fork()
        self.result['body'] = 'untrusted comment'
        with self.assertRaisesRegex(ValueError, 'must not contain files'):
            self.publish('comment')
        self.assertEqual(self.writes(), [])

    def test_expected_head_rejection_is_not_retried(self):
        self.commit_response = {'errors': [{'type': 'STALE_DATA'}]}
        with self.assertRaisesRegex(ValueError, 'not created'):
            self.publish()
        self.assertEqual(len(self.writes()), 1)


if __name__ == '__main__':
    unittest.main()

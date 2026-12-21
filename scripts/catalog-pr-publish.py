#!/usr/bin/env python3
import base64
import io
import json
import os
import re
import stat
import subprocess
from datetime import datetime
from urllib.parse import quote
from zipfile import ZipFile

REPO = 'Kilo-Org/cloud'
REPO_ID = 1145038391
WORKFLOW_PATH = '.github/workflows/kilo-mcp-catalog.yml'
CATALOG = 'services/kilo-mcp/catalog.json'
SKILL = '.kilo/skills/kilo-mcp/SKILL.md'
ZIP_LIMIT = 2_000_000
PAYLOAD_LIMIT = 4_000_000
FILE_LIMITS = {CATALOG: 3_000_000, SKILL: 128_000}
RESULT_FIELDS = {'pr', 'kind', 'baseRef', 'mergeSha', 'baseSha', 'headSha'}
CREATE_COMMIT = '''
mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}
'''


def gh(path, payload=None):
    command = ['gh', 'api', path]
    if payload is not None:
        command.extend(['--method', 'POST', '--input', '-'])
    return subprocess.run(
        command, input=None if payload is None else json.dumps(payload).encode(),
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=30,
    ).stdout


def read_result(archive):
    if len(archive) > ZIP_LIMIT:
        raise ValueError('catalog artifact archive exceeds its bound')
    with ZipFile(io.BytesIO(archive)) as zipped:
        entries = zipped.infolist()
        if len(entries) != 1:
            raise ValueError('catalog artifact must contain exactly one file')
        entry = entries[0]
        kind = stat.S_IFMT(entry.external_attr >> 16)
        if (
            entry.orig_filename != 'result.json' or entry.is_dir()
            or kind not in (0, stat.S_IFREG) or not 0 < entry.file_size <= PAYLOAD_LIMIT
        ):
            raise ValueError('catalog artifact contains an unexpected entry')
        result = json.loads(zipped.read(entry))
    if not isinstance(result, dict) or type(result.get('pr')) is not int or result['pr'] < 1:
        raise ValueError('catalog artifact does not identify a PR')
    return result


def additions(result):
    files = result.get('files')
    if not isinstance(files, dict) or set(files) != set(FILE_LIMITS):
        raise ValueError('catalog artifact names unexpected output files')
    encoded = []
    for path, limit in FILE_LIMITS.items():
        value = files[path]
        if not isinstance(value, str) or '\0' in value:
            raise ValueError('catalog output must be text')
        if not 0 < len(data := value.encode()) <= limit:
            raise ValueError('catalog output exceeds its bound')
        encoded.append({'path': path, 'contents': base64.b64encode(data).decode('ascii')})
    if not isinstance(json.loads(files[CATALOG]), dict):
        raise ValueError('catalog output is not an object')
    return encoded


def admitted_run(event, mode):
    run = event.get('workflow_run') or {}
    if (
        event.get('action') != 'completed' or run.get('event') != 'pull_request'
        or run.get('status') != 'completed' or run.get('conclusion') != 'failure'
        or run.get('path') != WORKFLOW_PATH or run.get('repository', {}).get('id') != REPO_ID
        or type(run.get('id')) is not int or type(run.get('run_attempt')) is not int
        or not re.fullmatch(r'[a-f0-9]{40}', run.get('head_sha') or '')
        or not run.get('head_branch')
    ):
        return None
    head_repo = (run.get('head_repository') or {}).get('id')
    if type(head_repo) is not int or (head_repo == REPO_ID) != (mode == 'commit'):
        return None
    return run


def current_pr(pull, run, mode):
    head = pull.get('head') or {}
    base = pull.get('base') or {}
    branch = run['head_branch']
    return (
        pull.get('state') == 'open' and bool(base.get('ref'))
        and (base.get('repo') or {}).get('id') == REPO_ID
        and (base.get('repo') or {}).get('default_branch') == 'main'
        and head.get('ref') == branch and head.get('sha') == run['head_sha']
        and (head.get('repo') or {}).get('id') == run['head_repository']['id']
        and (mode == 'comment' or branch not in {'main', base['ref']})
    )


def verified_tested_merge(repo_path, pull, result, api):
    base_ref = pull['base']['ref']
    merge_sha = result['mergeSha']
    if result.get('baseRef') != base_ref or pull.get('merge_commit_sha') != merge_sha:
        return False
    merge = json.loads(api(f'{repo_path}/git/commits/{merge_sha}'))
    if (
        merge.get('sha') != merge_sha
        or [parent.get('sha') for parent in merge.get('parents', [])] != [result['baseSha'], result['headSha']]
    ):
        raise ValueError('catalog result does not match the real tested merge parents')
    # The PR's base.sha can lag the actual branch tip.
    ref = json.loads(api(f'{repo_path}/git/ref/heads/{quote(base_ref, safe="")}'))
    return (
        ref.get('ref') == f'refs/heads/{base_ref}'
        and ref.get('object', {}).get('type') == 'commit'
        and ref['object'].get('sha') == result['baseSha']
    )


def publish(event, mode, api=gh):
    run = admitted_run(event, mode)
    if run is None:
        return
    repo_path = f'repos/{REPO}'
    workflow = json.loads(api(f'{repo_path}/actions/workflows/kilo-mcp-catalog.yml'))
    if workflow.get('path') != WORKFLOW_PATH or workflow.get('id') != run.get('workflow_id'):
        raise ValueError('catalog workflow identity mismatch')
    name = f'catalog-pr-result-{run["run_attempt"]}'
    route = f'{repo_path}/actions/runs/{run["id"]}/artifacts?name={name}'
    response = json.loads(api(route))
    if response['total_count'] == 0:
        return
    attempt = json.loads(api(f'{repo_path}/actions/runs/{run["id"]}/attempts/{run["run_attempt"]}'))
    if any(attempt.get(key) != run[key] for key in ('id', 'run_attempt', 'workflow_id', 'head_sha', 'conclusion')):
        raise ValueError('catalog run attempt identity mismatch')
    [artifact] = response['artifacts']
    if (
        response['total_count'] != 1 or artifact.get('name') != name or artifact.get('expired') is not False
        or type(artifact.get('id')) is not int or not 0 < artifact['size_in_bytes'] <= ZIP_LIMIT
        or datetime.fromisoformat(artifact['created_at']) < datetime.fromisoformat(attempt['run_started_at'])
    ):
        raise ValueError('catalog artifact metadata did not match')
    result = read_result(api(f'{repo_path}/actions/artifacts/{artifact["id"]}/zip'))
    if result.get('headSha') != run['head_sha'] or any(
        not isinstance(sha := result.get(key), str) or not re.fullmatch(r'[a-f0-9]{40}', sha)
        for key in ('mergeSha', 'baseSha')
    ):
        raise ValueError('catalog result does not identify the triggering head and tested merge')
    number = result['pr']
    pull = json.loads(api(f'{repo_path}/pulls/{number}'))
    if pull.get('number') != number or not current_pr(pull, run, mode):
        raise ValueError('current PR does not match the triggering run')
    if not verified_tested_merge(repo_path, pull, result, api):
        print('Catalog publication skipped: tested merge or base moved; rerun on the current base.')
        return
    associated = attempt.get('pull_requests') or []
    if mode == 'commit':
        if not any(
            pr.get('number') == number and pr.get('head', {}).get('sha') == result['headSha']
            and pr.get('base', {}).get('ref') == result['baseRef']
            for pr in associated
        ) or result.get('kind') != 'drift':
            raise ValueError('catalog commit must match the exact PR base and head associated with the run')
        if set(result) != RESULT_FIELDS | {'files'}:
            raise ValueError('unexpected fields in catalog commit result')
        branch = run['head_branch']
        state = json.loads(api(f'{repo_path}/branches/{quote(branch, safe="")}'))
        if state.get('protected') is not False or state.get('commit', {}).get('sha') != run['head_sha']:
            raise ValueError('catalog commit requires an unchanged, unprotected branch')
        response = json.loads(api('graphql', {'query': CREATE_COMMIT, 'variables': {'input': {
            'branch': {'repositoryNameWithOwner': REPO, 'branchName': branch},
            'expectedHeadOid': run['head_sha'],
            'message': {'headline': 'chore(kilo-mcp): refresh catalog and skill from CI'},
            'fileChanges': {'additions': additions(result)},
        }}}))
        if not (response.get('data') or {}).get('createCommitOnBranch'):
            raise ValueError('catalog commit was not created')
        return
    if associated and not any(pr.get('number') == number for pr in associated):
        raise ValueError('catalog comment must match the triggering PR')
    if set(result) != RESULT_FIELDS:
        raise ValueError('fork catalog result must not contain files')
    if result.get('kind') == 'drift':
        message = 'Apply the `catalog.patch` artifact from the catalog check and push the changes.'
    elif result.get('kind') == 'dump-failed':
        message = 'Check the catalog run log. Add any missing summaries to `services/kilo-mcp/catalog.json` and push.'
    else:
        raise ValueError('unknown fork catalog result')
    link = f'https://github.com/{REPO}/actions/runs/{run["id"]}/attempts/{run["run_attempt"]}'
    api(f'{repo_path}/issues/{number}/comments', {'body': f'{message}\n\n[Catalog check]({link})'})


if __name__ == '__main__':
    mode = os.environ['CATALOG_PUBLISH_MODE']
    if mode not in ('commit', 'comment') or os.environ.get('GITHUB_REPOSITORY') != REPO:
        raise SystemExit('catalog publisher refused this context')
    with open(os.environ['GITHUB_EVENT_PATH'], encoding='utf-8') as source:
        publish(json.load(source), mode)

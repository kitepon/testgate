// 試験が起こすゲートに、呼び出し元の TESTGATE_* の動作スイッチ（TESTGATE_FULL=1 npm test など）を持ち込ませない。
// 道具の場所を指す TESTGATE_PYTHON・TESTGATE_TOOLS_PYTHON・TESTGATE_PRUNE_TOOLS は、ホストごとの実環境なので残す。
for (const k of ['FULL', 'FULL_LIMIT_SEC', 'PHASE', 'ADAPTERS', 'LOG', 'SELECT_TIMEOUT_MS', 'RTK_TIMEOUT_MS', 'DOTNET_NOFILTER', 'CI_FIRST_FILE']) delete process.env['TESTGATE_' + k]

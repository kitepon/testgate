// 共有サーバーで、参加したリポジトリの全体試験を止める条件（docs/ci-first.md）。守るのはサーバーの容量だけなので、読めない物があれば止めない。
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

const HOST_MARKER = '/srv/bellteam/shared/tools/testgate/ci-first-host'

export const CI_FIRST_MESSAGE = 'testgate: このサーバーでは、このリポジトリの全体試験を手元で流さない。ブランチを push して下書き PR（gh pr create --draft）を開くと CI が流す。CI が緑になったら gh pr ready、その後 merge。直している間は node --test <ファイル> で一本ずつ流せる。GitHub がジョブを起動しない時だけ TESTGATE_FULL=1 TESTGATE_FULL_LIMIT_SEC=1500 npm test。'

// argv は利用者が渡した元の語（adapter が絞った後の物ではない）。root は git の最上位で、そこより上の package.json は見ない。
export function ciFirstStops({ argv, cwd, root, env }) {
  if (env.TESTGATE_FULL === '1' || !existsSync(env.TESTGATE_CI_FIRST_FILE || HOST_MARKER)) return false
  try {
    const top = root ? realpathSync(root) : null
    for (let dir = realpathSync(cwd); ; dir = dirname(dir)) {
      const file = join(dir, 'package.json')
      if (existsSync(file)) {
        const entry = JSON.parse(readFileSync(file, 'utf8'))?.testgate?.ciFirst
        return Array.isArray(entry) && entry.length > 0 && entry.every(t => typeof t === 'string' && t && argv.includes(t))
      }
      if (!top || dir === top || dir === dirname(dir)) return false
    }
  } catch { return false }
}

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { onTestFinished } from 'vitest'

/** テスト終了時に削除される一時ディレクトリを作る (テスト内で呼ぶ) */
export function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'samechan-'))
  onTestFinished(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

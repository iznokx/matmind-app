import { readdirSync } from 'node:fs';
import path from 'node:path';

/** The app's sources that may hold a visible text, as repository paths. */
export function sourceFiles(root: string): string[] {
  return ['src/app', 'src/shared']
    .flatMap((dir) =>
      readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' }).map(
        (file) => `${dir}/${file.replaceAll('\\', '/')}`,
      ),
    )
    .filter((file) => /\.tsx?$/u.test(file) && !file.endsWith('.d.ts'))
    .sort();
}

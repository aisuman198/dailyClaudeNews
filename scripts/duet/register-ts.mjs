// Duet の実行環境で、ビルド用の依存を入れずに src/*.ts を直接動かすためのフック。
// Node 標準の型除去は import './x.js' を './x.ts' に読み替えないので、その読み替えだけを行う。
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.endsWith('.ts')) {
      return nextResolve(specifier.replace(/\.js$/, '.ts'), context)
    }
    return nextResolve(specifier, context)
  },
})

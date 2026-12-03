import coreWebVitals from "eslint-config-next/core-web-vitals"
import typescript from "eslint-config-next/typescript"

/**
 * Конфиг появился вместе с самим eslint: скрипт `lint` ссылался на `eslint .`,
 * но ни пакета, ни конфига в проекте не было — команда падала с
 * `eslint: command not found`, то есть линтер никогда не запускался (Д57).
 *
 * eslint-config-next 16 экспортирует УЖЕ плоский конфиг (массив), поэтому
 * `FlatCompat` не нужен: с ним ESLint 10 падает на
 * `TypeError: Converting circular structure to JSON`.
 */
const config = [
  ...coreWebVitals,
  ...typescript,
  {
    ignores: [
      "node_modules/**",
      ".next/**",
      ".v0/**",
      ".mcp-hub-cache/**",
      // Ревизия c8: rollback-копии автообновлятора — рантайм-артефакт со
      // старыми версиями компонентов; не линтится и не коммитится.
      ".mcp-hub-updater/**",
      "user_read_only_context/**",
      "v0_memories/**",
    ],
  },
  {
    rules: {
      // Ответы провайдеров разбираются из произвольного JSON — точные типы там недостижимы.
      "@typescript-eslint/no-explicit-any": "off",
      // Пустой catch — осознанный приём: деградация вместо падения (см. semantic.ts).
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  /*
   * ARCH7 §5.2 (этап 7.0): приведения, которые прячут контракт.
   * Литерал с `as T` компилируется даже без обязательного поля — вместо него
   * аннотация типа или `satisfies`. Файлы .mts (scripts/, bench/) и tests/
   * проверяет гард R24 (scripts/guards/arch7.mjs) по AST: в тестах приведение
   * допустимо только с пометкой `contract-cast:` и под счётчиком baseline.
   */
  {
    files: ["lib/**/*.{ts,tsx}", "app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "hooks/**/*.{ts,tsx}", "scripts/**/*.ts", "bench/**/*.ts"],
    rules: {
      "@typescript-eslint/consistent-type-assertions": ["error", { assertionStyle: "as", objectLiteralTypeAssertions: "never" }],
    },
  },
  {
    files: ["lib/**/*.{ts,tsx}", "app/**/*.{ts,tsx}", "scripts/**/*.ts", "bench/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "TSAsExpression[typeAnnotation.type='TSNeverKeyword']", message: "`as never` прячет нарушение контракта (ARCH7 R24): аннотация, satisfies или стенд tests/helpers/builders.ts" },
        { selector: "TSTypeAssertion[typeAnnotation.type='TSNeverKeyword']", message: "`<never>` прячет нарушение контракта (ARCH7 R24)" },
        { selector: "TSAsExpression[expression.type='TSAsExpression'][expression.typeAnnotation.type='TSUnknownKeyword']", message: "`as unknown as` прячет нарушение контракта (ARCH7 R24): защитник типа или одиночное сужение совместимого типа" },
      ],
    },
  },
]

export default config

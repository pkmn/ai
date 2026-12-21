import pkmn from "@pkmn/eslint-config";

const BOT_IDENT_RE = /(?:^|[^a-zA-Z])bots?(?:$|[^a-z])|[a-z]Bots?(?:$|[A-Z0-9_])|^Bots?[A-Z]/;
const DISCORD_ALLOWED_BOT_IDENTS = new Set([
  "bot",
  "Bot",
  "bot_id",
  "DISCORD_BOT_TOKEN",
  "isOwnBotMessage",
  "ownBotId",
  "VGC_BOT_TOKEN",
]);

const pkmnLocalPlugin = {
  rules: {
    "no-bot-identifier": {
      meta: {
        type: "suggestion",
        docs: {description: "Use 'agent' or 'project' instead of 'bot' in identifiers."},
        schema: [],
      },
      create(context) {
        const isDiscord =
          /\/server\/discord(?:\.ts|\/.*\.ts)$/.test(context.filename.replace(/\\/g, "/"));
        return {
          Identifier(node) {
            if (isDiscord && DISCORD_ALLOWED_BOT_IDENTS.has(node.name)) return;
            if (BOT_IDENT_RE.test(node.name.replace(/vgcBot/gi, ""))) {
              context.report({
                node,
                message: `Avoid 'bot' in identifier '${node.name}'; use 'agent' or 'project'.`,
              });
            }
          },
        };
      },
    },
  },
};

const SOURCE_FILES = [
  "arena/**/*.{ts,tsx}",
  "db/**/*.{ts,tsx}",
  "server/**/*.{ts,tsx}",
  "static/**/*.{ts,tsx}",
  "teams/**/*.{ts,tsx}",
  "tools/**/*.{ts,tsx}",
];

const TS_RESTRICTED_SYNTAX = [
  "WithStatement",
  {
    selector: "TSEnumDeclaration",
    message: "Use string literal unions instead of TypeScript `enum`.",
  },
  {
    selector: "VariableDeclarator[id.name=/^DEFAULT_/]",
    message: "Do not prefix constants with `DEFAULT_`; name constants directly.",
  },
  {
    selector: "TSTypeAliasDeclaration > TSUnionType > TSLiteralType > Literal[value=/^[a-z0-9]+_[a-z0-9_]+$/]",
    message: "Avoid `snake_case` in TypeScript string literal unions.",
  },
];

const SOURCE_RESTRICTED_SYNTAX = [
  {
    selector: "BinaryExpression[left.property.name='NODE_ENV'][right.value='development']",
    message: "Gate prod/dev behavior strictly on `NODE_ENV === 'production'` (or `!== 'production'`).",
  },
  {
    selector: "BinaryExpression[right.property.name='NODE_ENV'][left.value='development']",
    message: "Gate prod/dev behavior strictly on `NODE_ENV === 'production'` (or `!== 'production'`).",
  },
  {
    selector: "MemberExpression[object.object.name='process'][object.property.name='env'][property.name=/^(PORT|HOST|ARENA_DB_PATH|PUBLIC_URL)$/]",
    message: "Hardcode canonical port (1234) and paths; do not read PORT/HOST/ARENA_DB_PATH/PUBLIC_URL.",
  },
  {
    selector: "MemberExpression[object.object.name='process'][object.property.name='env'][property.value=/^(PORT|HOST|ARENA_DB_PATH|PUBLIC_URL)$/]",
    message: "Hardcode canonical port (1234) and paths; do not read PORT/HOST/ARENA_DB_PATH/PUBLIC_URL.",
  },
];

export default [...pkmn, {
  ignores: ["eslint.config.mjs", ".shots/", "build/", "public/", "private/", "teams/*/", "wiki/"]
}, {
  files: ["**/*.{ts,tsx}"],
  rules: {
    "id-denylist": ["error", "toId"],
    "no-restricted-syntax": ["error", ...TS_RESTRICTED_SYNTAX],
    "no-restricted-imports": "off",
    "@typescript-eslint/no-restricted-imports": ["error", {
      paths: [{
        name: "vitest",
        message: "Do not import devDependency 'vitest'; use Vitest globals typed by @types/jest so production `npm install --omit=dev && tsc` succeeds.",
      }],
    }],
  },
}, {
  files: SOURCE_FILES,
  rules: {
    "max-params": ["error", 8],
    "no-restricted-syntax": ["error", ...TS_RESTRICTED_SYNTAX, ...SOURCE_RESTRICTED_SYNTAX],
  },
}, {
  files: SOURCE_FILES,
  plugins: {"pkmn-local": pkmnLocalPlugin},
  rules: {
    "pkmn-local/no-bot-identifier": "error",
  },
}, {
  files: ["server/**/*.{ts,tsx}", "static/build.{ts,tsx}", "tools/**/*.{ts,tsx}"],
  rules: {
    "@typescript-eslint/no-require-imports": "off",
    "@typescript-eslint/no-var-requires": "off",
  }
}, {
  files: ["arena/**/*.{ts,tsx}", "db/**/*.{ts,tsx}", "server/**/*.{ts,tsx}", "static/**/*.{ts,tsx}"],
  ignores: ["server/teams.ts"],
  rules: {
    "no-restricted-imports": "off",
    "@typescript-eslint/no-restricted-imports": ["error", {
      paths: [
        {
          name: "vitest",
          message: "Do not import devDependency 'vitest'; use Vitest globals typed by @types/jest.",
        },
        {
          name: "@pkmn/sim",
          message: "Use server/sim.ts (versioned worker pool) for @pkmn/sim runtime calls, or use `import type`.",
          allowTypeImports: true,
        },
        {
          name: "@pkmn/randoms",
          message: "Use server/sim.ts (versioned worker pool) for @pkmn/randoms runtime calls, or use `import type`.",
          allowTypeImports: true,
        },
      ],
      patterns: [{
        group: ["@pkmn/mods", "@pkmn/mods/*"],
        message: "Use server/sim.ts (versioned worker pool) for @pkmn/mods runtime calls, or use `import type`.",
        allowTypeImports: true,
      }],
    }],
  },
}, {
  files: ["test/projects.test.ts"],
  rules: {"jest/no-conditional-expect": "off"}
}];

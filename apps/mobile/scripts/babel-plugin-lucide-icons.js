const fs = require('node:fs');
const path = require('node:path');

const APP_SRC_DIR = path.resolve(__dirname, '../src');
const ICONS_FILE = path.join(APP_SRC_DIR, 'components/ui/icons.ts');
const ICONS_MODULE_BASE = ICONS_FILE.replace(/\.ts$/, '');
const ICONS_SPECIFIERS = new Set(['@/components/ui/icons', '@/components/ui/icons.ts']);

let cachedIconsMtimeMs;
let cachedIcons;

function loadIconMap() {
  const { mtimeMs } = fs.statSync(ICONS_FILE);
  if (cachedIcons && cachedIconsMtimeMs === mtimeMs) {
    return cachedIcons;
  }

  const source = fs.readFileSync(ICONS_FILE, 'utf8');
  const icons = new Map();
  const re =
    /export\s*\{\s*default\s+as\s+([A-Za-z_$][\w$]*)\s*\}\s*from\s*['"]lucide-react-native\/icons\/([^'"]+)['"]\s*;?/g;
  for (let match = re.exec(source); match; match = re.exec(source)) {
    icons.set(match[1], match[2]);
  }

  cachedIconsMtimeMs = mtimeMs;
  cachedIcons = icons;
  return icons;
}

function isAppSourceFile(filename) {
  const relative = path.relative(APP_SRC_DIR, path.resolve(filename));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isIconsBarrelSource(source, filename) {
  if (ICONS_SPECIFIERS.has(source)) return true;
  if (!source.startsWith('.')) return false;
  const resolved = path.resolve(path.dirname(filename), source);
  return resolved.replace(/\.[cm]?[jt]sx?$/, '') === ICONS_MODULE_BASE;
}

function isTypeSpecifier(specifier) {
  return specifier.importKind === 'type' || specifier.importKind === 'typeof';
}

function createTypeOnlyImport(t, specifiers, source) {
  const declaration = t.importDeclaration(
    specifiers.map(specifier => {
      const imported = t.isIdentifier(specifier.imported)
        ? t.identifier(specifier.imported.name)
        : t.stringLiteral(specifier.imported.value);
      return t.importSpecifier(t.identifier(specifier.local.name), imported);
    }),
    t.stringLiteral(source)
  );
  declaration.importKind = 'type';
  return declaration;
}

module.exports = function babelPluginLucideIcons({ types: t }) {
  return {
    name: 'babel-plugin-lucide-icons',
    visitor: {
      Program(programPath, state) {
        const filename = state.file.opts.filename;
        if (!filename || !isAppSourceFile(filename)) return;

        const body = programPath.node.body;
        const nextBody = [];
        let changed = false;
        let icons;

        for (const statement of body) {
          if (t.isExportNamedDeclaration(statement) && statement.source) {
            const source = statement.source.value;
            if (
              statement.exportKind === 'type' ||
              statement.specifiers.length === 0 ||
              !isIconsBarrelSource(source, filename) ||
              !statement.specifiers.every(specifier => t.isExportSpecifier(specifier))
            ) {
              nextBody.push(statement);
              continue;
            }

            if (!icons) icons = loadIconMap();
            const mapped = [];
            const unmapped = [];
            for (const specifier of statement.specifiers) {
              const exportedName = t.isIdentifier(specifier.exported)
                ? specifier.exported
                : t.stringLiteral(specifier.exported.value);
              if (specifier.exportKind === 'type') {
                unmapped.push({ specifier, exportedName, typeOnly: true });
                continue;
              }
              const importedName = t.isIdentifier(specifier.local) ? specifier.local.name : null;
              const target = importedName ? icons.get(importedName) : undefined;
              if (target) {
                mapped.push({ exportedName, target });
              } else {
                unmapped.push({ specifier, exportedName, typeOnly: false });
              }
            }

            if (mapped.length === 0) {
              nextBody.push(statement);
              continue;
            }

            changed = true;
            mapped.forEach(({ exportedName, target }, index) => {
              const declaration = t.exportNamedDeclaration(
                null,
                [t.exportSpecifier(t.identifier('default'), exportedName)],
                t.stringLiteral(`lucide-react-native/icons/${target}`)
              );
              if (index === 0 && statement.leadingComments) {
                declaration.leadingComments = statement.leadingComments;
              }
              nextBody.push(declaration);
            });

            const valueUnmapped = unmapped.filter(entry => !entry.typeOnly);
            const typeUnmapped = unmapped.filter(entry => entry.typeOnly);
            if (valueUnmapped.length > 0) {
              nextBody.push(
                t.exportNamedDeclaration(
                  null,
                  valueUnmapped.map(entry =>
                    t.exportSpecifier(entry.specifier.local, entry.specifier.exported)
                  ),
                  t.stringLiteral(source)
                )
              );
            }
            if (typeUnmapped.length > 0) {
              const declaration = t.exportNamedDeclaration(
                null,
                typeUnmapped.map(entry =>
                  t.exportSpecifier(entry.specifier.local, entry.specifier.exported)
                ),
                t.stringLiteral(source)
              );
              declaration.exportKind = 'type';
              nextBody.push(declaration);
            }
            continue;
          }

          if (!t.isImportDeclaration(statement)) {
            nextBody.push(statement);
            continue;
          }

          const source = statement.source.value;
          if (
            statement.importKind === 'type' ||
            statement.importKind === 'typeof' ||
            statement.specifiers.length === 0 ||
            !isIconsBarrelSource(source, filename) ||
            !statement.specifiers.every(specifier => t.isImportSpecifier(specifier))
          ) {
            nextBody.push(statement);
            continue;
          }

          if (!icons) icons = loadIconMap();
          const mapped = [];
          const unmappedValues = [];
          const typeSpecifiers = [];
          for (const specifier of statement.specifiers) {
            if (isTypeSpecifier(specifier)) {
              typeSpecifiers.push(specifier);
              continue;
            }
            const importedName = t.isIdentifier(specifier.imported)
              ? specifier.imported.name
              : null;
            const target = importedName ? icons.get(importedName) : undefined;
            if (target) {
              mapped.push({ specifier, target });
            } else {
              unmappedValues.push(specifier);
            }
          }

          if (mapped.length === 0) {
            nextBody.push(statement);
            continue;
          }

          changed = true;
          mapped.forEach(({ specifier, target }, index) => {
            const declaration = t.importDeclaration(
              [t.importDefaultSpecifier(t.identifier(specifier.local.name))],
              t.stringLiteral(`lucide-react-native/icons/${target}`)
            );
            if (index === 0 && statement.leadingComments) {
              declaration.leadingComments = statement.leadingComments;
            }
            nextBody.push(declaration);
          });

          if (typeSpecifiers.length > 0) {
            nextBody.push(createTypeOnlyImport(t, typeSpecifiers, source));
          }
          if (unmappedValues.length > 0) {
            nextBody.push(t.importDeclaration(unmappedValues, t.stringLiteral(source)));
          }
        }

        if (changed) {
          programPath.node.body = nextBody;
        }
      },
    },
  };
};

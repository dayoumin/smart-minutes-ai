import ts from 'typescript';

// A DOM ref may position an element after measuring it, e.g. SettingsHint.
export function runtimeStyleProperties(file, text) {
    const properties = new Set();
    const visit = node => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const { expression: target, name } = node.expression;
            const [key, value] = node.arguments;
            if (name.text === 'setProperty' && ts.isPropertyAccessExpression(target)
                && target.name.text === 'style' && key && ts.isStringLiteralLike(key)
                && key.text.startsWith('--') && value && value.kind !== ts.SyntaxKind.NullKeyword
                && !(ts.isStringLiteralLike(value) && !value.text.trim())) {
                properties.add(key.text);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest));
    return properties;
}

import ts from 'typescript';
import { validatePatchedSpec } from './repair-policy.js';
import { repairPreservesObjective } from '../../lib/failure-intel.js';

export class RepairSafetyError extends Error {
  constructor(message: string) { super(`Repair safety declined: ${message}`); this.name = 'RepairSafetyError'; }
}
const INPUTS = new Set(['fill', 'type', 'pressSequentially', 'selectOption', 'setInputFiles', 'press', 'dispatchEvent', 'post', 'put', 'patch', 'delete']);
const SELECTOR_ACTIONS = new Set(['click', 'dblclick', 'tap', 'fill', 'type', 'pressSequentially', 'press', 'check', 'uncheck', 'selectOption', 'setInputFiles', 'hover', 'focus', 'dispatchEvent']);
const EFFECTS = new Set([...INPUTS, 'click', 'dblclick', 'tap', 'press', 'check', 'uncheck', 'hover', 'focus', 'dispatchEvent', 'submit', 'goto', 'evaluate', 'evaluateHandle', 'post', 'put', 'patch', 'delete']);
function sourceCalls(source: string) {
  const file = ts.createSourceFile('repair.spec.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declarations = new Map<string, string[]>();
  const calls: Array<{ method: string; input: string | null; text: string }> = [];
  const compact = (node: ts.Node) => node.getText(file);
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      declarations.set(node.name.text, [...(declarations.get(node.name.text) ?? []), compact(node.initializer)]);
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  const expand = (node: ts.Node): string => {
    if (ts.isStringLiteralLike(node)) return JSON.stringify(node.text);
    // Include bindings as well as the expression, so changing `invalidEmail`'s
    // initializer cannot hide behind an unchanged fill(invalidEmail) call.
    const refs: string[] = [];
    const visit = (part: ts.Node) => {
      if (ts.isIdentifier(part) && declarations.has(part.text)) refs.push(`${part.text}=${declarations.get(part.text)!.join('|')}`);
      ts.forEachChild(part, visit);
    };
    visit(node);
    return `${compact(node)}${refs.length ? ` [${refs.join(';')}]` : ''}`;
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const method = ts.isPropertyAccessExpression(expr) ? expr.name.text
        : ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression) ? expr.argumentExpression.text : '';
      const receiver = ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr) ? compact(expr.expression) : '';
      const index = receiver === 'page' || receiver === 'frame' ? 1 : 0;
      const arg = node.arguments[index];
      calls.push({ method, input: INPUTS.has(method) && arg ? expand(arg) : null, text: compact(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return calls;
}
export const inputValues = (source: string) => sourceCalls(source).filter(c => c.input !== null).map(c => c.input!);
export function validateInputsPreserved(before: string, after: string, authorizedNewValues: string[] = []) {
  const original = inputValues(before), proposed = inputValues(after);
  // Preserve ordering as well as values: swapping positive/negative test data is not a repair.
  let at = 0;
  const authorized = new Set(authorizedNewValues.map(v => JSON.stringify(v)));
  for (const value of proposed) {
    if (value === original[at]) { at++; continue; }
    if (!authorized.has(value)) return 'Repair removed or changed a test input, or introduced an input not from the test specification or authorized test data';
  }
  return at === original.length ? null : 'Repair removed or changed a test input';
}
export function introducedSideEffects(before: string, after: string) {
  const previous = sourceCalls(before).filter(c => EFFECTS.has(c.method)).map(c => c.text);
  return sourceCalls(after).filter(c => EFFECTS.has(c.method)).filter(c => {
    const i = previous.indexOf(c.text); if (i < 0) return true; previous.splice(i, 1); return false;
  }).map(c => c.method);
}
export function repairRequiresApproval(before: string, after: string) {
  // Existing clicks/typing also execute during verification; prior execution is not approval.
  const readOnly = new Set(['goto', 'locator', 'getByRole', 'getByText', 'getByLabel', 'getByTestId', 'getByPlaceholder', 'getByAltText', 'getByTitle', 'frameLocator', 'first', 'last', 'nth', 'filter', 'count', 'textContent', 'innerText', 'isVisible', 'isEnabled', 'getAttribute', 'title', 'url']);
  return sourceCalls(after).some(c => {
    if (/^(?:expect(?:\.soft)?\(|test(?:\.describe|\.step|\.info)?\()/.test(c.text)) return false;
    return !readOnly.has(c.method); // Unknown helpers may contain side effects: require approval.
  }) || introducedSideEffects(before, after).length > 0;
}
export function assertRepairSafety(before: string, after: string, adapterId = 'playwright-ts') {
  if (adapterId !== 'playwright-ts') throw new RepairSafetyError('staged verification currently supports Playwright specifications only');
  const error = validatePatchedSpec(before, after, adapterId, { maxChangedLines: 120, maxBytesDelta: 20000 })
    ?? validateInputsPreserved(before, after);
  if (error) throw new RepairSafetyError(error);
  const objective = repairPreservesObjective(before, after);
  if (!objective.ok) throw new RepairSafetyError(objective.reasons.join('; '));
  const contract = (source: string) => {
    const file = ts.createSourceFile('contract.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const locatorMethods = new Set(['locator', 'getByRole', 'getByText', 'getByLabel', 'getByTestId', 'getByPlaceholder', 'getByAltText', 'getByTitle', 'frameLocator', 'first', 'last', 'nth', 'filter']);
    const immutable: string[] = [], actions: string[] = [];
    // page.fill(selector, value) and page.locator(selector).fill(value) are the same action on a
    // located element: the selector is what a locator repair may change, in either style.
    // Values and every other argument stay part of the action, and inputs are checked separately.
    const actionSignature = (node: ts.CallExpression, method: string) => {
      if (!ts.isPropertyAccessExpression(node.expression)) return shape(node);
      const receiver = node.expression.expression;
      const selectorFirst = ['page', 'frame'].includes(receiver.getText(file)) && SELECTOR_ACTIONS.has(method) && node.arguments.length > 0;
      const args = selectorFirst ? node.arguments.slice(1) : [...node.arguments];
      return `${selectorFirst ? '<locator>' : shape(receiver)}.${method}(${args.map(shape).join(',')})`;
    };
    // A generator placeholder for a missing locator stands for the action it names. A click can be
    // resolved by a locator repair; a fill never can here, because its value is not recorded.
    const placeholderAction = (node: ts.Node) => {
      if (!ts.isCallExpression(node) || node.expression.getText(file) !== 'Promise.reject') return null;
      const error = node.arguments[0];
      if (!error || !ts.isNewExpression(error) || error.expression.getText(file) !== 'Error') return null;
      const message = error.arguments?.[0];
      if (!message || !ts.isStringLiteralLike(message)) return null;
      try {
        const info = JSON.parse(message.text);
        if (info?.code !== 'GENERATED_LOCATOR_MISSING') return null;
        return info.action === 'click' ? '<locator>.click()' : `<unresolvable ${String(info.action)} placeholder>`;
      } catch { return null; }
    };
    const shape = (node: ts.Node): string => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && locatorMethods.has(node.expression.name.text)) return '<locator>';
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return `callback(${node.parameters.map(p => p.getText(file)).join(',')})`;
      if (ts.isStringLiteralLike(node)) return JSON.stringify(node.text);
      return `${node.kind}[${node.getChildren(file).map(shape).join('|') || node.getText(file)}]`;
    };
    const visit = (node: ts.Node) => {
      const placeholder = placeholderAction(node);
      if (placeholder) { actions.push(placeholder); return; }
      if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBinaryExpression(node) || ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)
          || ts.isConditionalExpression(node) || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)
          || ts.isSwitchStatement(node) || ts.isNewExpression(node) || ts.isImportDeclaration(node)) immutable.push(shape(node));
      if (ts.isCallExpression(node)) {
        const method = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
        if (EFFECTS.has(method)) actions.push(actionSignature(node, method));
        else if (!locatorMethods.has(method) && !method.startsWith('to') && node.expression.getText(file) !== 'expect') {
          immutable.push(`${shape(node.expression)}(${node.arguments.map(shape).join(',')})`);
        }
        // Opaque page JavaScript is not a locator repair, even with action approval.
        if (['evaluate', 'evaluateHandle'].includes(method)) immutable.push(node.getText(file));
      }
      ts.forEachChild(node, visit);
    };
    visit(file); return { immutable, actions };
  };
  const original = contract(before), proposed = contract(after);
  if (JSON.stringify(original.immutable) !== JSON.stringify(proposed.immutable)) throw new RepairSafetyError('Repair changed data bindings, control structure, or opaque executable code; manual review is required');
  let at = 0;
  for (const action of proposed.actions) if (action === original.actions[at]) at++;
  if (at !== original.actions.length) throw new RepairSafetyError('Repair removed or changed original test actions');
}

export function calculate(expression) {
  const source = expression.replaceAll('×', '*').replaceAll('÷', '/').replaceAll('−', '-')
    .replaceAll('π', String(Math.PI));
  const tokens = source.match(/(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+\-*/^()%]/g) || [];
  if (tokens.join('') !== source || tokens.length > 256) throw new Error('expression');
  let index = 0;
  function parse(minimum) {
    const token = tokens[index++];
    let value;
    if (token === '+' || token === '-') value = (token === '-' ? -1 : 1) * parse(3);
    else if (token === '(') {
      value = parse(0);
      if (tokens[index++] !== ')') throw new Error('parentheses');
    } else if (token && /^[\d.]/.test(token)) value = Number(token);
    else throw new Error('operand');

    const precedence = { '+': 1, '-': 1, '*': 2, '/': 2, '^': 3, '%': 4 };
    while (precedence[tokens[index]] >= minimum) {
      const operator = tokens[index++];
      if (operator === '%') {
        value /= 100;
        continue;
      }
      const right = parse(precedence[operator] + (operator === '^' ? 0 : 1));
      switch (operator) {
        case '+': value += right; break;
        case '-': value -= right; break;
        case '*': value *= right; break;
        case '/': value /= right; break;
        case '^': value **= right; break;
      }
    }
    return value;
  }
  const value = parse(0);
  if (index !== tokens.length || !Number.isFinite(value)) throw new Error('result');
  return +value.toPrecision(12);
}

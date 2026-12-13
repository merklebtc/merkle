// Ordinals sat tracking: first in first out. The sats of all inputs, in input order, are laid end to end
// and handed out to the outputs in output order. A sat past the last output went to the fee (burned for
// this purpose); a sat that lands in an OP_RETURN output is burned too.

function outValue(o) {
  if (typeof o === 'bigint') return o;
  if (typeof o === 'number') return BigInt(o);
  const v = o.value ?? o.amount;
  if (v === undefined || v === null) throw new Error('satFlow: output without value');
  return BigInt(v);
}
function isOpReturn(o) {
  if (!o || typeof o !== 'object') return false;
  if (o.scriptpubkey_type === 'op_return') return true;
  const s = o.scriptpubkey ?? o.script;
  if (typeof s === 'string') return s.slice(0, 2).toLowerCase() === '6a';
  if (s instanceof Uint8Array) return s[0] === 0x6a;
  return false;
}

/**
 * satFlow(tx, inputValues, satOffsetInInputs)
 *   tx: { outputs:[{value|amount, script?}] } | esplora tx { vout:[{value, scriptpubkey_type}] } | [values]
 *   inputValues: [bigint|number] in input order; satOffsetInInputs: offset of the sat across all inputs
 * -> { vout, offset, burned: false } | { vout, offset, burned: true, opReturn: true } | { burned: true, fee: true, feeOffset }
 */
export function satFlow(tx, inputValues, satOffsetInInputs) {
  const outs = Array.isArray(tx) ? tx : tx.outputs || tx.vout;
  if (!Array.isArray(outs)) throw new Error('satFlow: tx has no outputs');
  const totalIn = inputValues.reduce((s, v) => s + BigInt(v), 0n);
  const off = BigInt(satOffsetInInputs);
  if (off < 0n || off >= totalIn) throw new Error('satFlow: sat offset outside the inputs');
  let acc = 0n;
  for (let i = 0; i < outs.length; i++) {
    const v = outValue(outs[i]);
    if (off < acc + v) {
      const r = { vout: i, offset: off - acc, burned: false };
      if (isOpReturn(outs[i])) { r.burned = true; r.opReturn = true; }
      return r;
    }
    acc += v;
  }
  return { burned: true, fee: true, feeOffset: off - acc };
}

/** offset of a sat across a tx's inputs, given the input index and the sat's offset within that input */
export function inputOffset(inputValues, vin, offsetInInput) {
  let acc = 0n;
  for (let i = 0; i < vin; i++) acc += BigInt(inputValues[i]);
  return acc + BigInt(offsetInInput);
}

import bs58 from 'bs58';

// A keypair the app keeps for itself: made once, backed up insert only, then always read back from storage.
export async function savedKeypair({ storage, web3, label }) {
  const saved = await storage.getKey(label);
  if (saved) {
    const kp = web3.Keypair.fromSecretKey(bs58.decode(saved.secret));
    if (kp.publicKey.toBase58() !== saved.publicKey) throw new Error(`saved key ${label} reads back wrong`);
    return kp;
  }
  const kp = web3.Keypair.generate();
  await storage.backupKey({ label, publicKey: kp.publicKey.toBase58(), secret: kp.secretKey });
  const back = await storage.getKey(label);
  if (!back) throw new Error(`saved key ${label} did not read back`);
  // two instances racing: the key that won the insert is the one used
  const used = web3.Keypair.fromSecretKey(bs58.decode(back.secret));
  if (used.publicKey.toBase58() !== back.publicKey) throw new Error(`saved key ${label} reads back wrong`);
  return used;
}

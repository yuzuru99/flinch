// Checks the fee-free path: keeper claims live LP residuals, then swaps YES<->NO to a target price.
const fs=require("fs"),path=require("path");process.chdir(path.join(__dirname,".."));
const {Connection,Keypair,PublicKey}=require("@solana/web3.js");const {AnchorProvider,Wallet}=require("@anchor-lang/core");const {PmAmmClient,decodeName}=require("@pm-amm/sdk");const {getAssociatedTokenAddressSync}=require("@solana/spl-token");
const PM=require("../pmmath.cjs");
const kp=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("secrets/devnet-keeper.json"))));const conn=new Connection("https://api.devnet.solana.com","confirmed");
const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(kp),{commitment:"confirmed"}),new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));const now=()=>Math.floor(Date.now()/1000);
(async()=>{const H=await import(path.resolve("pmhelpers.mjs"));
 for(let i=0;i<30;i++){const all=await c.program.account.market.all([{memcmp:{offset:8,bytes:kp.publicKey.toBase58()}}]);
 const m=all.filter(x=>!x.account.resolved&&x.account.endTs.toNumber()>now()+40&&now()-x.account.startTs.toNumber()>60).sort((a,b)=>a.account.endTs-b.account.endTs)[0];
 if(!m){await sleep(10000);continue}
 await c.send.claimLpResiduals(m.publicKey).catch(e=>console.log("claim err",e.message.slice(0,80)));
 const acc=await c.fetchMarket(m.publicKey);const st=PM.state(acc,now());const target=st.price>0.5?st.price-0.06:st.price+0.06;
 const tr=PM.tradeToPrice(st,target);const mint=tr.tokenDir==="noToYes"?c.noMint(m.publicKey):c.yesMint(m.publicKey);
 const held=Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint,kp.publicKey))).value.amount);
 console.log(decodeName(acc.name),"pool",st.price.toFixed(4),"target",target.toFixed(4),tr.tokenDir,"need",(tr.tokens/1e6).toFixed(3),"held",(held/1e6).toFixed(3));
 if(held<tr.tokens){console.log("not enough tokens yet");return}
 const q=H.quoteSwap(acc,tr.tokenDir,tr.tokens,now());const sig=await c.send.swap(m.publicKey,tr.tokenDir,tr.tokens,H.minOutput(q,300));
 const after=PM.state(await c.fetchMarket(m.publicKey),now());console.log("after",after.price.toFixed(4),sig.slice(0,10));return}})().catch(e=>{console.error("ERR",e.message);process.exit(1)});

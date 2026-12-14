const escapeAttribute = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The source offer an AGPL section 13 deployment owes its users. Configured rather than assumed:
 * a self-hosted instance may publish its source anywhere, and an operator who has not configured
 * one should not have a broken link invented for them.
 */
function sourceOffer(sourceUrl: string | undefined): string {
  if (!sourceUrl) return '<p class="source">No source link is configured for this instance.</p>';
  return `<p class="source"><a href="${escapeAttribute(sourceUrl)}">Corresponding source for this instance</a></p>`;
}

export type InstancePageLinks = {
  sourceUrl?: string | undefined;
};

export function renderInstancePage(links: InstancePageLinks = {}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <meta name="theme-color" content="#f8f6ef" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#141a15" media="(prefers-color-scheme: dark)" />
  <meta name="description" content="A self-hosted Tangerine instance: open-source voice AI for property management." />
  <title>Tangerine</title>
  <link rel="icon" href="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCIgcm9sZT0iaW1nIiBhcmlhLWxhYmVsPSJUYW5nZXJpbmUiPjxjaXJjbGUgY3g9IjMyIiBjeT0iMzgiIHI9IjI0IiBmaWxsPSIjZjU2MTBiIi8+PHBhdGggZD0iTTMyIDE3QzMyIDYgNDQgMiA1MiA1QzUwIDE0IDQyIDE5IDMyIDE3WiIgZmlsbD0iIzRkODYwMCIvPjxyZWN0IHg9IjMwIiB5PSI1IiB3aWR0aD0iNCIgaGVpZ2h0PSIxMyIgcng9IjIiIGZpbGw9IiM3YTRhMTYiLz48L3N2Zz4=" type="image/svg+xml" />
  <link rel="icon" type="image/png" sizes="32x32" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAEy0lEQVR42q2XX4jUVRTHP+fe38xv/q2ubEL0EIZSZBBUYvQQi0+BaWQ0FiUqFhlSIYWVic1OREaoUUSQWboPluy+RD30ECZLPQQ+JBSLFAj5aIW7O7MzOzP33tPD7M6OO7u2u855mvnN75zvued+zznfgZuwoTy20E/UeqBIfgg79735nnXd2kEefZ+N247z7Nb3WAfIjfxkOWAKIqAHN69+ApXUke+vfg3olgK32AyHgZeiGFOv0jCWP7zjx9v6eO3EXlzTfdbMcsEPPNbXI8hX1siZjzau69n8ATtshl9tzCvBY2qTeA3YOMs9KHJiL438UCdetNySZ6Yaibq1VVUNI49cPpdMsEHr0KjgZuLaBFod50pfnQOADOcJc+MsqQJawPACkRYwY2kJQCBB2sRsaNQI3qFApIo3FptMYwXeGiwylR/CINeXf9EV0AKGUUSKeGie4ugWH43RDKl1fGSxAgSFOIt1Nf6emuDgd4c4UyhgitvxyyKh5rEy3HSe2tNzF/jHjUj/hOfOj69m7igL5vcH/6GeUlBC1hCm4LNzWQ6zj2sUMBQ7S7+oCsyAj+2M12aSdiBoyMcJExOgV5RbE0oJuHsiolEGB/JQ1bJhIsrhTZ8wcU1HEVlOG57vJ9o0givtzj6TivgkimRVpaao4hDEgDS0yaEVKq3m8gI2A/WGVhoN3Z8brHzeXsVFJaD9RDKCK+3K7s+l5MOaU5zHiWDbfWY+uLYvoiCKs4YolRRKtVBYcaryzkzM/01gJtvS7uxTuVjOVhvqQsCILK1jgqJG8JlYolI17F0xWDkxXyWkg+1FtLondbsR+xuQdR6WCt6eRMISBJwi98VflC9RQKSNlNcHbhJGQzBH4oT0NDxhueAARhDn0WQkccPrMaFzDkj76aVIGHsuXpcK0aiCDc3fpQu7KkQGaTi9PzdYuTiUx26fvgozdypGwT4Zx5LwSugSOKqEZEJEjDwNkF8/G7c9gdBksWyahpZurWoRRL2i0A9AcZaIpvVOkaD9RIquDUFBu5cAivjmfa7RHWQFVKera2hf0GtW5lBWOe1uBVQQp6DKyko23QswUGhLoGW93br1heduZr513MK8OF4GGY8E0M6WuYkraK5K1RK2Og4wUGzGNy2iFjAyghP0sjHCfLv7JkgYIgOI/CWfUp5RVfO2oQojmO5WQBUVKwj6EwCFWQHb0YZRMMO1unoj02l05+qNa7LwLMDw6GzcVgJSJGgemxosX3KBb9NJMarzr9Al7gOficXUnJ7Pnq5e0AJm+3DnHGja+mZ/Rpg36k6rkUVUF1Yzi+CeWgN1rz4R8er06WVBUSpFAnlM6nTpz5rTl+OEWBFCWAYfFFQUl47FTjlej09WLmrbDliUIJnYlXm7J22K1boSAk5kcSI2gDdgMimR8pQe7Tk1eWDRgmSuMJnYlX4xlTDHE1bSk3VVFI8gKKbl3eyroIoq2FxSpBHU1Txv9pyaPLZkSdahjnZm742TvAtsTUTSPGJQ/DQ7rAFrBAx4p3j0B+f0UPZ09cKNwJcsyyefzzwQIdtUeViVNaq6UkGMyDhwJRJ+rkv4Jnuy+stc35v6c6qF6ZHdJqV03+pcpV7uzQCEzLh8+W+pbfAIA9dLr4XsPzi+OS5+Lx9BAAAAAElFTkSuQmCC" />
  <link rel="icon" type="image/png" sizes="16x16" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAACUUlEQVR42o2TTUiUURSGn3PvN/86g6YLI8ySWhT9g4taFLSKqN24qSgrhDZBUGFtTGoX0TqIEiICP1ctaqsEgVSrwCA3LoqijFK/ccbPufe0mBnL0uguL+977jnPea/wn+foAC12HR0f80y96aeKoAB2NfHgQYKxHsRtaj+1vzu3O3NxYX3KMmoDrubm2bPrM+HkNoRx1Pxp1iJ2aBwnIS4uBVsWNy4+SMQ8CxJsTSZJC4yGvbjidgRgRQEdxEiIe3+itVkvZI7tyLq9X41KbFlaqjL9rsLxp9d5zCAm7MUBBL+/LEO4+b7cyZRdvImarkNtFToW1DdPp+3msgnaFkxSiNBJROo+AzBSxEqIm+/LXWpKySNRuqIKrt1W/WGjpud7IC1V2UCB0eh0dkBC3Eixxk+0bi6dz+5LIK+rHuc8YgSjUEMtgMdbg09ZCaKl6oHCcOWlFrFm7EsNhjouJwLBedRIrTOpt2gUjGC8B2NQK/ZKY/SauZ9EKc5NpQM6K1VUBLNqGBSftJjY8+lbVOruDCkbgFlbaEK04BRBkLXCpII4BdDmlnwuvwyxMDNbApmzAmht7DU6wAp4JGrKl+YATB1iDDphrQD4fyTaBYGowCu5S1mLWPMLht5xHqwB1b+LqOKNgCpirNxu3BsJcVrE5h6WJxZify2dkiBlMV7xCk7B+Tq8TEaCKPY3svejF43syIokhrjoTPZs0spgwkjnMk6FqtcPsfO3csPlew3t8hpX/IUh/I9z+daMuCN4dqIIgb5djMzz/JNopqFpeH4CWNb6Nx7f9KsAAAAASUVORK5CYII=" />
  <link rel="apple-touch-icon" sizes="180x180" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAYAAAA9zQYyAAAXQElEQVR42u2deZQeVZnGf/fWV9/aaxKSNCSEEAiJhCUssoQBZBk2BVdEWUcZBwRcOAIO41GOx2UEjowexAUQQQJHHUZBVtlkCYtGQGQJISGSDbJ0ev32qnvnj1udBBJCtu6u+vp9zskhhA7pVP2+p573vW/dqyqlLotI1CDScglEArRIJECLRAK0SCRAiwRokUiAFokEaJFIgBaJBGiRAC0SCdAikQAtEgnQIpEALRKgRSIBWiQSoEUiAVokEqBFArQomTLWYK0ZkX/3lNz+RgI5RClNLt2MtSG1oExoQudcykMpJQ4tir8sltAE5NItpLTP84seYsnqeXg6TT4/hnx+DOlUBoDQBBgTYm1j7l4hDp1whSbA9zJkc228seI5fv34FTw5726asikmjt6HqR0zmbbTIUzb8WDGtkwgnx8D1mKCMvWwRmgCFAqlFEol39+UbDSTUFeOMnI200ZveSV3zb2W2+d8n1pgKGQ0oTVU6xCGoBQ057JMHD2d3Tr2Za8JR7L7+P0Z2zqRdKYFrMEEVephNfGAC9CDCp3FmhDtpQCFNSEWi9beNsULawzZdAGwPPP6Pfzsoa+ypHMpTVmXlY0NAYVWDkwLhGFILYAgqhVbc3kmjJ7CbuMPYO+JRzNl3F6Ma5tMOtPsAA9rBEF17Z8pQI90mI0h5adJpZuoVXqxNiSTawagXOzZKqiNCUl5Pr5fYPHql7n+4Ut4av6fyKQg46eiAvC9bqcDHKVRWIIwpBZCPXAO3prPsWP7rkzfcRYfmHAYu43fmx1aJmFMgKf9Tfx/BejG7zYYB2/Xijd58o6fseilZ6hXK4ydtAcHHnc6HzjkBMr9ayLn3pJ40UKx2svvnr6SO579EdWgQj6tnWtvcZE34OAaIsDrIdQC8DRk/SwHTjmKS06+FU1yuiNSFA6CM6czeXpWLeOXl5/GkteeI9fUCijeWvQKLz3xR07/xg3s+6FTqRTXoDbp1JbQhGT9AtrzeXLe77j+4ctYtmYJuTTk0xqz1f1mi7EWot+vlSLjK3Jpjdaa1b0V9p98DLlsO6XSajydDFTEobdvaEanUlT6+/j5Jafw9huvUGgdRRgEEGXnMAyoVUqc8+3ZTD/kRGrlno1CbUyIp1Oks60sXfki1z34Fea+8Wjknh6hMYMSA7TSlGuG6RNmcuXpj63N/SohLi196O3szn66wLxnH2DZ/BfIt4wiqNew1mCtJQwDtJfChAHP3nsz1hh4FyjWGowNyWXbCDHc+OBXufCmQ/nrwkfJpzXplH6frLytn0mF1h7nHX0NfiqHMWFiYJbIsb1hwAKaJa//Ha29jS4/WxPiZ3KsWDyfarmblJ9Z+3WhCcn4eTw/z6P/+DW/fvw7vLl6Pvk0FLIeJlr1Gyx52qO3HHLk9BPYY8JhVCpdaJ0sRATowbioKX+TRZq1Fs9Lre3zhiZwq3qFdhYt/xs3PPqfzH3jQRTQkvMwxgw6zKAIDWT9NJ88+DKsjRrYSbv2gt9gPLbtZn2NsQZlQvK5MVQqXVz/p69w/ws30F0q0pzVa117KORpTU8p5KzDv8z0SUdQKianEBSgYwG9IePnSWWbePiFG/nN01fz+tvzKGScKw8VyABKKWqBYXRTMx/Z70Lq1f5tWvwRoEcizKkcb6x4gdufuZon592J1tCWT2FMOKQwu86Golo3nHfMFYxunUS5vCZx2VmAHsY4kvLSdJdW8o3fHseq/hKtOQ+iibmhllYexWrItB2nc9LM86lWexMLM0jbbnguukpRrPZQrpVoy7vZCzOMA/nWKk495HKUlx6WD5UAnXyfRqsUnlJDHi/eUQiqFH2VkKNmnMzhM86gUulKZCEoQMcE6uGdYlMYDFnf4xMHXkIYVBsCBwF6pMYeremvGA6ffjJTJxxKrdaH1gK0KIFSShGEinGtYzj3Qz+kXi++z5CUAC2KbUGqSWmfzr6Ak2b+O6Pbd6EelBM1r7EpSdtuBMnTKcq1gHpQ46SZp/Dh/S6kVulLfCEoQI9AVwboKgbs0bEHnzr0Uo6ZcTb1eonQBg3jzgL0CMjKWmmKVdca/PQhX+TMw79FU34s5VInSumG26tDgN4WDbzxYa2bTLNm3b8Pe7zwqAch3ZWQg3Y/gjMP/yZ77Xwk9VoxUW+gCNCDCnAELAq0B34GPB+0DxiolkBpSA3fS6UD8aKnFNLRNp4Ljr+Co/Y8jYzfRKm8Bq28hoVZgN4SiHUKMk3gpR28lT7oXIJ96zV46w3smsWY15/F5nLY15dCrgWGcmIO96ZJpRYQGDh2r0/w+aN/wNj2KVTLXZQr3Q0NsgD9vlEijCAugJeBaj92wbOw6Hnsa49D13Ls0pehVoZyHTywnjNvSk3gNa19AXXQXVl7hGFIXzFg946pnHfsj5i5y1GEJqBUXIWn/cSOgwrQ26IBR01nwS9ApQ+7cC7273+CFx/ALn4RKmXXvdcK0jkXOzL5KDdb999qfpSrB9uVQVkoVkIKmRwXHX8Fx+17LvlMK+VqDwqiPTVGjgTo9UHOtThMVi7EPDF7PYgr4GsHcEvrOniNdT8P159Qs2AH/7J6QEUpTCrDfhMP5otHXcmkHQ+kVu2hXOkeMY4sQL8XyEphX3kM+8CPsa89Bd2r3wmxibJ0+P7jlZtTDirrfmypiyuX4OlLaTp64POTj+fI027H+FlKxU60NWjPH7G3dGQCPdBaezfIz98HQR2yWw7x+soou0lONVD1LVVvy2GuK/AtnLbK49OdGQqL76f42gGo4y7AO+Q0KIyCci+YwHViRphG3kYzYQCZHKQy2Fcfx973Y+wL9zqQ802u7baVm7hYIK0sS+seP1mdI6s2dGylIKhpwp2LdE7px6uBVZsHc6igNdCctcpnZjFF2bOESqFrZaiHMGkG+l8vRB16KmSaodzj/j4jYKPzkQf0gCsXRsPKBZjbLsXOvcvtN5tvdjd9O7TZHNTwZNHnjz0ZMtqufQxaoGgU07MBn2mr4Kkt+9hYBRkDnlUUPYseqDuVdj+q/VAPURP3RJ32XdT+J7tfC6quYyNAN1BWTucglcY+9ivMb/4LulduV5DfDXVBWx7tT/NQX5qqVRgLvrJMzYZrYQ63ohEy8OzY6Jik0qA1VIpgDOroL6A/8S1oHQvFNVEEUQJ0gm3ZwZpvg1X/xMy+FPvs7yGbgVTW5czB+5NJK+gOFW/WPOoWxvmGCb4htA7MQUNrYKPy/j6YsAf69CtR+30Eyt1RO1EL0ImMGCjIt2P/egfmxvOhZxU0tTrIh2DewkZVt69dkRhYRd26Xx8Sn/RSzq1Dgzr+AvTpV7kaol5p2IKxMYE2oVvwSGUwsy/BPvAT8Dy3YBIO7VvNdr2iUA3HA19r9+Et9aOmHoz+4s0wbjfoX+OAF6Dj3sWoQ64Vu2YJ9rqzsfPmQK7gHrMj9Ow+B7YH5T5o3gF99jWoQz4LfauiQSoBOqYwB9A0BlYvIvzBSbD4VddPDgdv+9nEQV2rgAnR5/8KNesMVywq1TCtvcapDkwAhXbsK484mJe9Cq1tUcQQmNd1ezLgZzC/+Dz2nqtdDNON8/RqDIc2IRRGY5+ajfnJWc6JMrkhHd9M1l2P0nx3H+rYs9BfuMFNDZow8U6d/KogDCDf5mC+7hzXb/Y8gXmTlWrkYaPasQ/fggH0537qrmXCgdaJh7nQBstfwfziXFfgaC0wb27/JaxBezv2wVuw9/+PmwMJagL0sMWMXDN0LsH8+LNu/iLlj+xOxtYoqENbM+aO72CfuhWaxw7qgpMAvVFzMeBnYc1yzA9Ocm+OpLPizFvr1NGLCea6c7BP3Qb59sRey4QCbcFLY269GPvmq9DULjBv8/X0wfMwv7oQVixwhpHAp13ygA7qUBiNufN72Kf/4FpzCc99sYlwfhaKvYTXnuFqkeiUWQF60C56AE2jsC/cjb3rKmgqDPlSdsNDnSvAwrmY2V+L3lw3AvSgPRZTGehbjbnl4mjGN3kOkgio883Y+6/Dzv09FNoTZRoJAtpAphnzv9+EZa9Drilx7pEo+RnM7MugZ0WUp60AvV1do9COfe5O7EM3QHOzG0ISDaJ5ZGH5Qsxvv+H2JsEI0NsvavjQswI7+1JIeZIyhkJhAM3N2Edvgrn/B9nWRHSS4g+0CSHTgr3ze9gl86NNXSRqDI2ZAF4Kc9tlUOpOxPx0vIG2FjJ57FuvYp68DQo56WoMdfTI5rHLF2LmzIZsS+yvf7yBNiH4eeyDP4XeNZBKC2RDfg8MpNPYB6+D/tXDurNqsoG2xsWLt17FPnkr5HLRoL5o6O9DDpbMx8y5zWXpGN8HHWtn8POYh34GPV2RO0s1OHx1TOTSa1/bsgL0FrvzspexT9wK+XyiJ8CS79LWzZkvnY8dyNIx7XjEF2g/j3niFuiJsrOYcwzuiY959Hqo9LqdmGK42KJj6QaeD32rsC/cB2lfJuniAnQ6A8sXYuc94U4zEKA388Jlm7EvPQSL/uEKEuk7x0NKQ62KfeKWaKMaAXpzrxz27/c1+jZsyXTpbAb72tPQudgNi8XMpeMFtLUuL3ctxb7yZ8hkxJ3jdn/8DHQux772BKTjt2qrY+cA6QL2tTmwanksHUAEYLDP3RM9QcWhN0W021H/+XvcKVRKMkf8WHbFoZ33OHQudbu4xsh04gO0te7idC3HvvqYxI345o4odry9LnbEaC49ZkCnYfmr0LMy2pJA4kY8a/boGOg35kZPVYkcG8/PXhq7+B9Qrsa2LSQauFdgF/0NMAL0e37qTR279CV3CJ+4c7y7Hak0ds3SKEfHp3iPF9AYt2uojl/1LHoX0F4aOpdA3+ro/HMB+p2PMD8Hb72OXbHA/VxegI23tIa6xc5/KlZzHTpWFyioQakn2p5AFPvCMAjdq1lKC9AbPMK0j134V3eA5Ag9pzpxscNX2DfmQlCJjQnFB2ilYfWbDmhZUElIjlaw6p9uW96Y3LN4PdtzzTKQlCQZ6/bsSKUlcmyQn8MadvGL7lMvLbuERI40tnMpdvVit3oYg/sWD6CVgrAKS14SoJNDdDQZuQxWL4lNLzpGkUO5T7koYTnaj9WYQvzmoUXJg1qm7UQiAVokEqBFAvQw1oXShE6eolNpBegNqgt3IJAoWTCbINrVSlYK18kYSOVRe8yCwIpTJ4JlBfUKavxuqB2nQb0Ui/sWo+EkD0ZNcMupAnQy3DkM3BmRTe3OpQXod6nSJ3P9iarAFFSL0Xk3Ejne+fgyAWqXmZDxZbg/KZEjsKjJ+0MqPi9kxAdoG8LYKe47khXDxADNDpPd8rcsfb87j9VdFhs1IVbztaL3qnsMpFMOaBPKPPSGn/YqjJ6IGr2TexVLgI63jIGURu28F9hAgN7wE+++HbXrByFEgI573KhXUR1TYdROUK8K0BsCbUF5MHYycVt9Em28iKd1HDSNAiNdjo18Jx4EVdSuB0IuG52HJ1DHE2gNAaips0Cl3NpBXDCKV9VchXG7wphJkqPjnp/9lGvZmXi91ByvhZWwBk07oPY6Fqp15wSi+LlzvQLjJ8PUQ6FWitW2EzEjxi2nqn1PBD8t2+nGFehaHbXnMdA0xplQjBSz8VEP6kXUlANhxylQq4hLx03WgOejZp4Yqym7mAKNKwYLo1EzjoFaXXJ07OJGFTomo3Y7yMUN5QnQ70u1CVD7ngApT2JH3ICu1lB7fgiadnCruzHzm/gBrTVU+lDTjoBph0KlLHvdxaa7UYd8AX3Ev7mOVAyfnjE9GjmEdB6934fdDpcSO2JAigfVKkzeFybuHcUNLUBv/sXrRc06EzomR8WhQB0Ho9HHfSna9iueUTC2J8lSr0FbB+qY/4BKVWLHcMfAchH2mIWa+eFoD29PgN4al9b/chZ07CIuPeyFeog+PnJnE8YXm/hew8ilWztQR58nLj2cxlIpwrRDnTuXe8FLCdBbJc+DSi/68LNRHbtAtSwuPRwKQ/TxX451dk4G0Cg3pNQ6HnXs+VCpiUsPtTuX+lDTZ61z55hf//ivK3spKHehjvsSau8joNgrUA+VTACZAvrMa9w1T8C7nskYlLAWUOgzfwjZ5qgokegx6EZSLKE/9nWYfCBU+xJxOlkygFbaXdBJ+6E/fjkUi7EuTBojavSj9jwMdcJXodTlziJMwreenIucglIX6rgvo2YcAX3dAvWgmEe0I1Iq7Z6IykvUthIJm800gEV/7loYMwGqMl46KIV4pYQ+80qYvH9iokYygVYeVPthpxnoz3wfQpnz2O65udSHOvRU1DEXQLE7MVEjoQ6N26WnbxVq1hmoEy+Crl53GpNoOxSBPbDTVPS5P3ctugSaRTKf1ynXytMfvwJ12Eehu0taedtEgXargW3j0RfMdke0mVCAHtKcZy1ohb5wNurgU6DcJ0XiVl1KDUEALePwLr3bbZhZKyUqNzcA0AM3og7WukfkqAlQ7k9c5hv2joZSUCqjz7wadtkf+jsT/bRLdotAR6/U51vxLv49tIyFSr849eYaggX6etHnXIU66FPQvzrx9Ujye1466nxMnom+9C5o63DFjUC9aSMI61DuR599FerEr7kZ5wa4ZqpS6mqMzZhNAJkm6O/E/PIC7DN3QlubHES0QTfDd0+xlh3QF9yKmn54rAf2Ry7Q4CrzdM799NrTsU/+AdpbouN75e1x1/Lshvbx6MvuRu2yv4sZDfQ0a6xlNu1Brezerjj/ZvQpF7lzW+qVkR1BlHY/erpR0w9Df/0e1KR9oX9Vw12XxnLoAVnjqvdcO/aJmzG3Xw5dy6GpLdrVdAQdeeGl3Ic8DFBHfwF9+pXgpd0HvQE7Qo0JtKPa9Vebd4BlL2FuOA/78hxoKjgnj/F7cdvnzio3KtDf4yLGad9FHfE5NzlnTcMuRDUw0JHCOmSbwFrMvddg//A9t3CQb3VQN+IBRV4KalWoVlAf/Bj6s/8N46euFzEad/6l8YF+dwRZ9BfsLRdjX5kD2bQrIhsFbB1tndbfD6PGo0/9NuqIc9yHuloaEXXEyAB6rVsHkHNvvNh7f4h58OewailkM5DOJhfsgQhVKkI2j9r/ZPQnvwUd06C0Zl1hOBLq3xEFNLjd57Vza7qWYv98E+aRG2Dl4vXANvFv8ynlQA5DKPVDNoc64KPo4y+C3Q52sapeHnGjACMP6LVgB26qLNMMa5ZgHrsJ+8iNDmxfudyNcmDHxrWVW+VTym28U6lCLos64OOo4y9C7fZBFy8q/VFROPJefhi5QIMD1YRuv4kIbPvYTdjn78MueNYdhpP2nWsPG9wRxCi3W361DAHQMQk141j0kefA7oeMeJAF6I2CnXXL57V+7IsPYZ+/F/vKo7Bi4Tq4/Uy0ybeN4LbbF3Kl103BGeOeJNWye/usdTRq94NQ+5yI2u8kGL0LhFUBWYDeBNg2dNk02xKtrq3Avv4M9oX7sC8/Ap2LoVpzna+UdsvJAxNqAzPEa5fa36s9ZteBu/bro99TKzuQA1z0KbSjph6M2vck1J5HwbgpoH2o9bvYobWALEBvTsaOFl48HzIF58rdy7FvL4D5c7Cdi2HBs9jelbDmLcDAwPmTCncOtt1EQRfW1329BjwNmTxqh11h3K6onfeBiXu6f46d7CCulxzEGPf9yPuUAvRW2LZzTKwrIv0M6DQQuvNGOpdgu1fC6n9iF/wFMjnoXYWdPydajbMbRop6HTV+CkzaBypF1Kid3Fa1qTRMmAEpH7yMO0M7qAnEAvQgRpIBwAcyayrtfmgNRMvJNoRS93vDZ61b0PHz6z0R6usihzXv/DMEYgF6aHP3u4pDpd5/Vc6YdbFG4XKHQvLwNkpe69hmS1Abd9D3XJhRUVGo5K0aATpRpG/lfxNti+T5JhKgRSIBWiQSoEUiAVokQItEArRIJECLRAK0SCRAiwRokUiAFokEaJFIgBaJBGiRAC0SCdAiUQz0/6ZK/ABh70YIAAAAAElFTkSuQmCC" />
  <style>
    :root {
      color-scheme: light dark;
      --paper: #f8f6ef; --surface: #fffdf8; --ink: #263529; --muted: #555e52; --line: #d9d8cb;
      --accent: #b23f19;
    }
    @media (prefers-color-scheme: dark) {
      :root { --paper: #141a15; --surface: #1c241d; --ink: #f1eee4; --muted: #b9bdb0; --line: #343f35; --accent: #ff9a6b; }
    }
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--ink); background: var(--paper); font-family: system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; font-size: 17px; line-height: 1.6; -webkit-font-smoothing: antialiased; }
    a { color: inherit; text-underline-offset: 4px; }
    a:focus-visible { outline: 3px solid var(--accent); outline-offset: 4px; border-radius: 4px; }
    h1, p, ul { margin: 0; }
    ul { padding: 0; list-style: none; }
    .wrap { max-width: 720px; margin: auto; padding: 56px 24px 48px; }
    .brand { display: flex; align-items: center; gap: 10px; font-size: 22px; font-weight: 700; letter-spacing: -0.03em; }
    .mark { width: 40px; height: 40px; flex: none; }
    h1 { margin: 40px 0 12px; font-family: Georgia, "Times New Roman", serif; font-weight: 400; font-size: clamp(30px, 5vw, 44px); line-height: 1.1; letter-spacing: -0.03em; text-wrap: balance; }
    p { color: var(--muted); }
    .links { display: grid; gap: 12px; margin-top: 28px; }
    .links a { display: inline-block; min-height: 44px; padding: 10px 16px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); text-decoration: none; }
    .links a:hover { border-color: var(--accent); }
    footer { margin-top: 48px; padding-top: 24px; border-top: 1px solid var(--line); font-size: 15px; }
    footer p + p { margin-top: 8px; }
    .source a { color: var(--ink); }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="brand">
      <img class="mark" src="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCIgcm9sZT0iaW1nIiBhcmlhLWxhYmVsPSJUYW5nZXJpbmUiPjxjaXJjbGUgY3g9IjMyIiBjeT0iMzgiIHI9IjI0IiBmaWxsPSIjZjU2MTBiIi8+PHBhdGggZD0iTTMyIDE3QzMyIDYgNDQgMiA1MiA1QzUwIDE0IDQyIDE5IDMyIDE3WiIgZmlsbD0iIzRkODYwMCIvPjxyZWN0IHg9IjMwIiB5PSI1IiB3aWR0aD0iNCIgaGVpZ2h0PSIxMyIgcng9IjIiIGZpbGw9IiM3YTRhMTYiLz48L3N2Zz4=" alt="" width="40" height="40" />
      <span>Tangerine</span>
    </header>
    <h1>This instance runs Tangerine.</h1>
    <p>Tangerine is open-source voice AI for property management, with optional SMS and web chat support. This deployment is hosted by its own operator.</p>
    <nav aria-label="Instance endpoints">
      <ul class="links">
        <li><a href="/docs">API reference</a></li>
        <li><a href="/openapi.json">OpenAPI document</a></li>
        <li><a href="/healthz">Health check</a></li>
        <li><a href="/readyz">Readiness check</a></li>
      </ul>
    </nav>
    <footer>
      <p>Tangerine is licensed under the GNU Affero General Public License v3.0 only (AGPL-3.0-only).</p>
      <p>Section 13 of that licence asks an operator running a modified version to offer its users the corresponding source.</p>
      ${sourceOffer(links.sourceUrl)}
    </footer>
  </main>
</body>
</html>`;
}

# Free use: the proxy

A small [Cloudflare Worker](https://developers.cloudflare.com/workers/) that lets Slicerdome's visitors
use one cheap model, Claude Haiku 5.5, without a key of their own. It holds an
[OpenRouter](https://openrouter.ai) key, which never reaches the page, and passes the page's chat
requests on with it. It is not part of the published page.

## What holds the spending

1. **OpenRouter**: the key has a limit of $50 that resets every month, a guardrail that allows only
   this model, and an account without automatic top-up. It holds whatever happens in the Worker,
   and if the key gets out. (OpenRouter does not say whether requests that run at the same time can
   go over it. What is certain is the credit in the account: keep no more there than may be lost.)
2. **The Worker** shares that out, and says in a sentence what to do when there is no more:

   | Limit (`wrangler.toml`) | US$ |
   |---|---|
   | `CAP_IP`: a visitor, per calendar month (UTC) | 0.10 |
   | `CAP_DAY`: everyone, per day (UTC) | 3 |
   | `CAP_MONTH`: everyone, per calendar month | 48 |

   - A request is charged the most it can cost before it is sent, 1 to 2 cents: a token for every
     byte of it, all new to the cache, and the longest reply. When the reply ends, that becomes what
     OpenRouter says it cost, usually around a tenth of a cent. A request must fit under each limit
     with that charge, so a visitor's share ends 1 or 2 cents early.
   - A reply that is stopped or breaks off stays charged in full. A request OpenRouter refuses is
     not charged.
   - At most two requests of a visitor run at a time.
   - So what the Worker has charged is never less than what was spent, whatever a request has in
     it and however many are sent at once: the limits above hold by themselves.

3. **Cloudflare's free plan** has no charge for going over it: after 100,000 requests in a day the
   Worker answers with errors until midnight UTC.

## What it lets through

- **Pages** of `ALLOWED_ORIGINS` and of localhost, not other sites' pages or other Workers. Scripts
  can send any origin; they meet the next two.
- **Visitors who passed a bot check** ([Turnstile](https://developers.cloudflare.com/turnstile/)) in
  the last 24 hours. It usually shows nothing; some visitors have to click.
- **Only what the page needs.** The request to OpenRouter is made anew (`rules.js`) with the model
  (exactly this one), text messages, the page's function tools, 5-minute cache marks and the temperature. The
  Worker sets the rest: replies of up to 16,000 tokens, streamed, from Anthropic itself, by a provider that does not
  collect data. Images, files, web search, other models and provider choices do not get through.
- **Requests of up to 90 KB.** Haiku costs five times as much from 100,000 tokens, and text can be
  made up to have a token a byte, so this is what keeps every request under that. Ordinary chats
  have about three bytes a token (30,000 tokens). The page removes old tool results from a long
  chat before it gets there.

## Privacy

- A visitor is an IPv4 address or the /56 block of an IPv6 one (people who share an address share
  its 10 cents). The ledger keeps only a keyed hash of it that changes every month, with what it
  has used and until when its bot check holds. Each month's records are deleted ten minutes into the next.
- Messages are not kept or logged, and neither are addresses; Cloudflare's logs of the Worker are off.
  If `wrangler tail` is run, it shows requests as they come in, with their headers and addresses.
- Messages go through Cloudflare to OpenRouter and Anthropic, and the bot check gets the visitor's
  address. The page says where messages go above the chat and in the welcome note. OpenRouter also gets the hash, to tell
  visitors apart if one misuses the key.

## Files

- `worker.js`: the requests, the bot check, passing replies on
- `rules.js`: what is passed on, the estimate, reading the cost, who a visitor is
- `ledger.js`: what has been spent, in one [Durable Object](https://developers.cloudflare.com/durable-objects/)
- `wrangler.toml`: the settings (no secrets)

## Try it on your computer

No account, key or money is needed.

```sh
node --test test/free-proxy.test.mjs   # the rules
node test/free-proxy-worker.mjs        # the whole Worker, with stand-ins for OpenRouter and the bot check
```

To try it with the page, run these in three terminals, then open
<http://localhost:8795/?free=http://localhost:8787>. (`?free=` works only on localhost.)

```sh
node test/mock-openrouter.mjs 8798
(cd free-proxy && npx wrangler@4.169.1 dev --port 8787 \
   --var UPSTREAM_URL:http://127.0.0.1:8798/chat --var SITEVERIFY_URL:http://127.0.0.1:8798/siteverify \
   --var OPENROUTER_KEY:mock --var TURNSTILE_SECRET:mock --var IP_SALT:mock)
node dev-server.mjs
```

Use only made-up secrets here: `wrangler dev` can show them.
The page's development server serves the repository's files, though not dotfiles and only to this computer.

## Set it up

1. **OpenRouter**
   - In [Keys](https://openrouter.ai/settings/keys), make a key `slicerdome-free` with a limit of $50
     that resets monthly. If the account has provider keys of its own (BYOK), make their use count toward the
     limit too.
   - Make a guardrail that allows only `anthropic/claude-haiku-5.5`, and assign it to that key.
   - Check that automatic top-up and the logging of prompts are off, and that there is some credit.
2. **Cloudflare**: make a free account, then sign in from this folder with `npx wrangler@4.169.1 login`.
   In the dashboard, under Workers, choose the account's `workers.dev` subdomain. It is public, and
   part of the Worker's address. (Without one, `deploy` tries to register this folder's name.)
3. **Turnstile**, in Cloudflare's dashboard: add a widget in "managed" mode for the hostnames
   `pieper.github.io` and `localhost`. It has a site key, which is public, and a secret key.
4. **Deploy and set the secrets**, in this folder. Until all three are set, the Worker
   answers that free use is not set up. The first two commands ask for the value and do not show it:

   ```sh
   npx wrangler@4.169.1 deploy
   npx wrangler@4.169.1 secret put OPENROUTER_KEY
   npx wrangler@4.169.1 secret put TURNSTILE_SECRET
   openssl rand -hex 32 | npx wrangler@4.169.1 secret put IP_SALT
   ```

5. **The page**: put the Worker's address (`https://slicerdome-free.<your subdomain>.workers.dev`) and the
   site key in `PROXY` in `src/free.js`, and publish the page. Until then it does not offer free use.
6. **Check**: ask the free model for something on the page, and compare what the page says it cost with the key's
   usage on OpenRouter. In Cloudflare's dashboard, look at the Worker's CPU time. The free plan allows
   10 ms a request; if requests fail on that (error 1102), use the paid plan ($5 a month), with a
   spending limit.

**To stop free use at once**, disable the key on OpenRouter. To take it off the page as well, empty
`PROXY` in `src/free.js` and publish the page.

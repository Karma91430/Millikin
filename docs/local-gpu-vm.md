# A 100 % local GPU VM

How to run Millikin on a VM next to one or more GPU servers (DGX or similar) serving models with
[vLLM](https://docs.vllm.ai/), with nothing leaving your network. The application side is the
**100 % local mode**; the network side is a firewall on the VM. You need both.

```
             private network (10.20.0.0/16)
 ┌──────────────────────┐        ┌───────────────────────────┐
 │ Millikin VM          │ ─────▶ │ dgx01  vLLM chat   :8000  │
 │  Millikin  :3210     │ ─────▶ │ dgx02  vLLM embed  :8001  │
 │  SearXNG   :8888     │        └───────────────────────────┘
 │  firewall: egress → private network only
 └──────────────────────┘
```

## 1. Serve the models with vLLM

On a GPU server, a chat model with tool calling (agents need it) and, on the same or another server,
an embedding model for the knowledge bases:

```bash
# chat model, OpenAI-compatible API on :8000
vllm serve Qwen/Qwen3-32B --host 0.0.0.0 --port 8000 --served-model-name qwen3-32b \
  --enable-auto-tool-choice --tool-call-parser hermes

# embedding model on :8001 (pooling task; the flag name depends on your vLLM version)
vllm serve BAAI/bge-m3 --host 0.0.0.0 --port 8001 --served-model-name bge-m3 --task embed
```

Download the weights once during setup, then start vLLM with `HF_HUB_OFFLINE=1` (and
`VLLM_NO_USAGE_STATS=1`) so the GPU servers do not reach Hugging Face or send usage statistics.
If you protect vLLM with `--api-key`, put the same key on the provider in Millikin.

## 2. Add vLLM as a provider

In **Réglages → Modèles et fournisseurs → Fournisseurs**, pick the **vLLM** preset (an OpenAI-compatible
provider) and set its URL, e.g. `http://dgx01.lan:8000/v1`. Add a second one for the embedding server
(`http://dgx02.lan:8001/v1`, slug `vllm-embed`). **Tester et synchroniser** lists the served models.

Then in **Réglages**: default model `vllm/qwen3-32b`, embedding model `vllm-embed/bge-m3`
(changing the embedding model means reindexing the documents).

## 3. Local web search (optional)

Run SearXNG on the VM, bound to localhost, with the JSON format enabled (`search.formats: [html, json]`
in `settings.yml`):

```bash
docker run -d --name searxng -p 127.0.0.1:8888:8080 -v ./searxng:/etc/searxng searxng/searxng
```

Be aware that SearXNG is a metasearch engine: Millikin only talks to your SearXNG, but SearXNG itself
queries public search engines. With the egress firewall below it can only reach the engines you allow,
so either give it a narrow exception, point it at internal sources only, or do not give agents the
web search tool.

## 4. Turn the 100 % local mode on

Either in **Réglages → 100 % local** (switch), or for the whole deployment:

```bash
MILLIKIN_LOCAL_ONLY=1 npm run start      # or Environment=MILLIKIN_LOCAL_ONLY=1 in the systemd unit
```

With the variable set the mode cannot be turned off from the interface (it shows as locked).

**Allowlist.** Names ending in `.lan`, `.local`, `.internal`, `.home.arpa`, single-label names
(`dgx01`) and IP addresses of the private ranges are local when they resolve to private addresses.
A name that looks public (`dgx01.lab.example.com`) is refused even when it resolves to a private
address, because a DNS answer can change between Millikin's check and the connection (DNS
rebinding). Add such names, or suffixes (`.lab.example.com`) or address ranges (`10.20.0.0/16`), to
**Liste blanche d'hôtes**.

**Internal registry.** If agents install packages, set **Registre npm interne** (Nexus, Verdaccio…):
it is passed to their commands as `npm_config_registry`, and its host is exempted from the dead proxy.

**Model downloads.** `ollama pull` stays possible on your explicit action, with a warning, while you
set the machine up; set **Téléchargements de modèles** to *Refusés* afterwards.

The badge in the menu turns green when nothing configured points outside the network; otherwise it is
orange and lists what is not compliant (providers, default models, agents and their projects, MCP
servers, SearXNG). The same report is in **Réglages → 100 % local** and in `GET /api/tools/health`
(`checks.local_only`, `local_only`).

## 5. Firewall: the part that makes it watertight

The mode makes Millikin refuse non-local targets and gives agent processes a proxy that goes nowhere.
A program started by an agent that ignores proxy variables, or opens raw sockets, can still reach the
internet: only the system can stop that. Apply egress rules on the VM, for example with nftables,
limited to the user running Millikin (here `millikin`) so the rest of the system keeps working:

```nft
# /etc/nftables.d/millikin-egress.nft — review and adapt before applying
table inet millikin_egress {
  set local4 { type ipv4_addr; flags interval; elements = { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 } }
  set local6 { type ipv6_addr; flags interval; elements = { fc00::/7, fe80::/10 } }

  chain output {
    type filter hook output priority filter; policy accept;
    meta skuid != "millikin" accept
    oif "lo" accept
    ct state established,related accept
    udp dport 53 ip daddr 10.20.0.53 accept          # your internal DNS only
    tcp dport 53 ip daddr 10.20.0.53 accept
    ip daddr @local4 accept
    ip6 daddr @local6 accept
    log prefix "millikin-egress-drop " counter reject
  }
}
```

The same with iptables (IPv4; repeat with ip6tables for `fc00::/7` and `fe80::/10`):

```bash
iptables -N MILLIKIN_EGRESS
iptables -A OUTPUT -m owner --uid-owner millikin -j MILLIKIN_EGRESS
iptables -A MILLIKIN_EGRESS -o lo -j ACCEPT
iptables -A MILLIKIN_EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A MILLIKIN_EGRESS -p udp --dport 53 -d 10.20.0.53 -j ACCEPT
iptables -A MILLIKIN_EGRESS -p tcp --dport 53 -d 10.20.0.53 -j ACCEPT
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16; do
  iptables -A MILLIKIN_EGRESS -d "$net" -j ACCEPT
done
iptables -A MILLIKIN_EGRESS -j LOG --log-prefix "millikin-egress-drop "
iptables -A MILLIKIN_EGRESS -j REJECT
```

Tighter is better: replace the private ranges with the exact GPU servers and ports
(`ip daddr { 10.20.0.11, 10.20.0.12 } tcp dport { 8000, 8001 } accept`). Do the same on the GPU
servers once the weights are downloaded. Allow only your internal DNS resolver: public DNS queries
themselves reveal host names.

Check from the VM, as the Millikin user: `curl -m 5 https://example.com` must fail, and
`curl http://dgx01.lan:8000/v1/models` must answer.

## What the mode does not guarantee

- It cannot see through a local relay: a "local" provider that forwards to a cloud API (LiteLLM, a
  proxy) passes the check. Only use providers you run yourself.
- It does not control the model servers: vLLM, Ollama and SearXNG make their own connections.
- Agent commands and stdio MCP servers are only slowed down by the dead proxy; the firewall stops them.
- Between Millikin's DNS check and the connection the name is resolved again; the allowlist rule limits
  this to names you vouch for, the firewall removes it.

# The image coding agents run in on the Compare page (see coding_agents.py). LLMDeck builds it on this
# machine and never publishes it: the agents come from npm under their own licences.
# The versions are pinned, so that a result names what ran. Changing this file makes LLMDeck offer an update.
# Not -slim: this one has git, python3 and the usual tools that agents call from their shell.
FROM node:22-bookworm

# Without a network at run time nothing can be fetched later, so ripgrep, which agents search with, is added here.
RUN npm install --global --no-audit --no-fund \
      opencode-ai@1.19.6 \
      @kilocode/cli@7.11.3 \
      @earendil-works/pi-coding-agent@1.12.0 \
      bun@1.5.0 \
      @oh-my-pi/pi-coding-agent@19.8.15 \
      @anthropic-ai/claude-code@2.1.358 \
      @vscode/ripgrep@1.18.0 \
 && ln -s "$(find /usr/local/lib/node_modules/@vscode/ripgrep -name rg -type f | head -1)" /usr/local/bin/rg \
 && rg --version \
 && npm cache clean --force

USER node
WORKDIR /work

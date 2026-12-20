.PHONY: check run

ENV_FILE := .env.local
ENVRUN := $(shell [ -x ../vault/bin/envrun ] && echo ../vault/bin/envrun || echo envrun)

check:
	bash scripts/check-env.sh
	pnpm run validate

run:
	$(ENVRUN) $(ENV_FILE) -- sh -c '$(CMD)'

PROJECT_NAME ?= okarin-$(ENV)

ENV ?= local
ENV_FILE ?= ./deploy/env/$(ENV).env
KAEDE_ENV_FILE ?= ./deploy/apps/kaede.$(ENV).env
STORAGE_BOOTSTRAP_ENV_FILE ?= ./deploy/apps/storage-bootstrap.$(ENV).env
DOCKER_BIN ?= docker
DOCKER_COMPOSE_BIN ?= $(DOCKER_BIN) compose

ifeq ($(filter local test staging production,$(ENV)),)
$(error Unsupported ENV='$(ENV)'. Use local|test|staging|production)
endif

ifneq ($(ENV),local)
DEPLOY_META_FILE ?= /var/tmp/okarin/runtime/$(ENV).env
endif

COMPOSE = ENV_FILE="$(abspath $(ENV_FILE))" \
	KAEDE_ENV_FILE="$(abspath $(KAEDE_ENV_FILE))" \
	STORAGE_BOOTSTRAP_ENV_FILE="$(abspath $(STORAGE_BOOTSTRAP_ENV_FILE))" \
	DEPLOY_META_FILE="$(abspath $(DEPLOY_META_FILE))" \
	$(DOCKER_COMPOSE_BIN) --env-file "$(abspath $(ENV_FILE))" -p "$(PROJECT_NAME)"
COMPOSE_FILES := -f docker/compose.yml -f docker/compose.$(ENV).yml
UP_ARGS := -d --build --remove-orphans

.PHONY: help pull up down logs ps config db-in db-status db-up db-down db-dump db-new db-seed-local kaede-admin-create-user storage-init storage-test

help:
	@echo "Usage examples:"
	@echo "  make up ENV=local"
	@echo "  make up ENV=staging ENV_FILE=./deploy/env/staging.env"
	@echo "  make up ENV=production ENV_FILE=./deploy/env/production.env"
	@echo "  make pull ENV=production ENV_FILE=./deploy/env/production.env"
	@echo "  make up ENV=production PROJECT_NAME=okarin-prod-a"
	@echo "  make db-in ENV=staging DOCKER_BIN='sudo docker'"
	@echo "  make ps ENV=staging DOCKER_BIN='sudo docker'"
	@echo "  make db-status ENV=local"
	@echo "  make db-up ENV=local"
	@echo "  make db-new ENV=local NAME=init"
	@echo "  make db-seed-local ENV=local ORG_ID=<uuid>"
	@echo "  make kaede-admin-create-user ENV=production ARGS=\"--email admin@example.com\""
	@echo "  make storage-init ENV=local"
	@echo "  make storage-test"

pull:
	$(COMPOSE) $(COMPOSE_FILES) pull

up:
	$(COMPOSE) $(COMPOSE_FILES) up $(UP_ARGS)

down:
	$(COMPOSE) $(COMPOSE_FILES) down

logs:
	$(COMPOSE) $(COMPOSE_FILES) logs -f

ps:
	$(COMPOSE) $(COMPOSE_FILES) ps

config:
	$(COMPOSE) $(COMPOSE_FILES) config

db-in:
	@set -e; \
	containers="$$( $(DOCKER_BIN) ps -q \
		--filter "label=com.docker.compose.project=$(PROJECT_NAME)" \
		--filter "label=com.docker.compose.service=postgres" \
		--filter "label=com.docker.compose.oneoff=False" )"; \
	set -- $$containers; \
	if [ "$$#" -ne 1 ]; then \
		printf 'Expected one running postgres container for %s, found %s. Check ENV (local, test, staging, production) or PROJECT_NAME.\n' "$(PROJECT_NAME)" "$$#" >&2; \
		exit 1; \
	fi; \
	exec $(DOCKER_BIN) exec -it "$$1" \
		sh -c 'exec psql -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"'

db-status:
	$(COMPOSE) $(COMPOSE_FILES) --profile tools run --rm dbmate status

db-up:
	$(COMPOSE) $(COMPOSE_FILES) --profile tools run --rm dbmate up

db-down:
	$(COMPOSE) $(COMPOSE_FILES) --profile tools run --rm dbmate down

db-dump:
	$(COMPOSE) $(COMPOSE_FILES) --profile tools run --rm dbmate dump

db-new:
ifndef NAME
	$(error NAME is required. Use NAME=create_something)
endif
	$(COMPOSE) $(COMPOSE_FILES) --profile tools run --rm dbmate new $(NAME)

db-seed-local:
ifneq ($(ENV),local)
	$(error db-seed-local requires ENV=local)
endif
ifndef ORG_ID
	$(error ORG_ID is required)
endif
	$(COMPOSE) $(COMPOSE_FILES) exec -T postgres \
		sh -ec 'test "$$APP_ENV" = local || { echo "Expected local PostgreSQL" >&2; exit 1; }; \
		exec psql -X -v ON_ERROR_STOP=1 -v organization_id="$$1" -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"' \
		sh "$$ORG_ID" < ./db/seeds/local_dev.sql

kaede-admin-create-user:
	$(COMPOSE) $(COMPOSE_FILES) exec kaede node dist/cli/admin-create-user.js $(ARGS)

storage-init:
	$(COMPOSE) $(COMPOSE_FILES) --profile tools run --rm storage-bootstrap

storage-test:
	sh ./storage/bootstrap/test_init_bucket.sh

# Common defaults/definitions

eq = $(if $(or $(1),$(2)),$(and $(findstring $(1),$(2)),\
                                $(findstring $(2),$(1))),1)

###########
# Aliases #
###########

down: docker.down
up: docker.up
logs: docker.logs

##################
# Docker commands #
##################

# Stop Docker Compose environment and remove containers, volumes and locally built images.
docker.down:
	-docker compose down --remove-orphans --volumes --rmi=local

# Run Docker Compose environment. Use `background=yes` to run detached.
docker.up: docker.down
	docker compose up --build \
		$(if $(call eq,$(background),yes),-d,)

docker.logs:
	docker compose logs -f

##################

.PHONY: down up logs \
        docker.down docker.up docker.logs

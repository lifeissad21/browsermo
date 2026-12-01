FROM mambaorg/micromamba:2.0 AS base

USER root
RUN apt-get update && apt-get install -y --no-install-recommends curl unzip ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install Bun
ENV BUN_INSTALL="/usr/local"
RUN curl -fsSL https://bun.sh/install | bash

# Create conda-forge computational chemistry environment (PSI4, xTB, OpenMOPAC, Open Babel, ASE)
RUN micromamba create -y -p /opt/conda/envs/browsermo-chem -c conda-forge \
      python=3.12 psi4 xtb mopac openbabel ase \
    && micromamba clean --all --yes

ENV BROWSERMO_CONDA_ENV="/opt/conda/envs/browsermo-chem"
ENV BROWSERMO_HOST="0.0.0.0"
ENV PORT="8787"

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build

EXPOSE 8787
CMD ["bun", "bridge/server.ts"]

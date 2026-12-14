FROM node:24-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 AS base

FROM base AS faketime
RUN apk add --no-cache build-base
ADD --checksum=sha256:8e56deeb805682b025107e095f1d94a6ea677472f05824cd475f5c5e6e1a5ddf https://codeload.github.com/wolfcw/libfaketime/tar.gz/refs/tags/v0.9.13 /tmp/libfaketime.tar.gz
RUN tar -xzf /tmp/libfaketime.tar.gz -C /tmp && make -C /tmp/libfaketime-0.9.13/src libfaketime.so.1

FROM base
COPY --from=faketime /tmp/libfaketime-0.9.13/src/libfaketime.so.1 /usr/lib/faketime/libfaketime.so.1
WORKDIR /fakes
COPY *.ts ./
RUN node --input-type=module -e 'import {stripTypeScriptTypes} from "node:module"; import {readdirSync,readFileSync,writeFileSync} from "node:fs"; for (const path of readdirSync(".").filter(p=>p.endsWith(".ts"))) writeFileSync(path.replace(/\.ts$/,".js"),stripTypeScriptTypes(readFileSync(path,"utf8"),{mode:"transform"}))'
USER node
EXPOSE 4010 2525
CMD ["node", "/fakes/server.js"]

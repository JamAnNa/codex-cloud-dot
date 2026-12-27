FROM docker.io/library/golang:1-alpine AS build
WORKDIR /src
COPY relay/go.mod relay/go.sum ./
RUN go mod download && go mod verify
COPY relay/main.go relay/room.go ./
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /out/relay .

FROM scratch
COPY LICENSE relay/websocket.LICENSE /licenses/
COPY --from=build /out/relay /relay
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/relay"]

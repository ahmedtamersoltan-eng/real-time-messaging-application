const socket = io();
const form = document.querySelector("#message-form");
const input = document.querySelector("#message");
const messages = document.querySelector("#messages");

form.addEventListener("submit", (event) => {
  event.preventDefault();

  if (input.value.trim()) {
    socket.emit("chat:message", input.value);
    input.value = "";
  }
});

socket.on("chat:message", (message) => {
  const item = document.createElement("li");
  item.textContent = message.text;
  messages.append(item);
});

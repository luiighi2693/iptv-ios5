-- Corre dentro de MAME (-autoboot_script): manda la pantalla por una FIFO, en BGRA crudo, y aplica
-- los controles que el servidor deja en un archivo de texto. La imagen sale sin girar: los juegos
-- de pantalla vertical los gira ffmpeg.
-- Variables: ARCADE_META (acá escribe "ancho alto" una vez), ARCADE_OUT (la FIFO), ARCADE_IN (los
-- controles, "U=0 D=0 L=0 R=0 A=0 B=0 C=0 S=0") y ARCADE_EVERY (manda 1 de cada N cuadros).
local m = manager.machine
local scr = m.screens:at(1)
local every = tonumber(os.getenv("ARCADE_EVERY") or "2")
local meta_path, out_path, in_path = os.getenv("ARCADE_META"), os.getenv("ARCADE_OUT"), os.getenv("ARCADE_IN")

-- Cada letra del archivo de controles y la entrada de MAME que mueve, siempre del jugador 1.
local TOKENS = {
  U = "P1_JOYSTICK_UP", D = "P1_JOYSTICK_DOWN", L = "P1_JOYSTICK_LEFT", R = "P1_JOYSTICK_RIGHT",
  A = "P1_BUTTON1", B = "P1_BUTTON2", C = "COIN1", S = "START1",
}

-- Por tipo y no por nombre: "Coin 1" o "P1 Up" cambian de un juego a otro, el tipo no.
local fields = {}
for key, token in pairs(TOKENS) do
  local kind, player = m.ioport:token_to_input_type(token)
  fields[key] = {}
  for _, port in pairs(m.ioport.ports) do
    for _, field in pairs(port.fields) do
      if field.type == kind and field.player == player then table.insert(fields[key], field) end
    end
  end
end

local pressed = {}
local function apply_inputs()
  local f = io.open(in_path, "r")
  if not f then return end
  local text = f:read("*a") or ""
  f:close()
  for key, value in text:gmatch("(%u)=([01])") do
    local on = value == "1"
    if fields[key] and pressed[key] ~= on then
      pressed[key] = on
      for _, field in ipairs(fields[key]) do field:set_value(on and 1 or 0) end
    end
  end
end

local out, width, height
local frame = 0
-- Global a propósito: si la suscripción queda sin referencia, MAME deja de llamarla.
arcade_frames = emu.add_machine_frame_notifier(function()
  apply_inputs()
  frame = frame + 1
  if frame % every ~= 0 then return end
  local pixels, w, h = scr:pixels()
  if not out then
    width, height = w, h
    -- Con rename: el servidor nunca lee el archivo a medio escribir.
    local meta = io.open(meta_path .. ".tmp", "w")
    meta:write(w .. " " .. h .. "\n")
    meta:close()
    os.rename(meta_path .. ".tmp", meta_path)
    out = io.open(out_path, "wb") -- se bloquea hasta que ffmpeg abre la FIFO
  end
  -- ffmpeg espera siempre el mismo tamaño: si el juego cambia de resolución, esos cuadros no salen.
  if w ~= width or h ~= height then return end
  out:write(pixels)
  out:flush()
end)

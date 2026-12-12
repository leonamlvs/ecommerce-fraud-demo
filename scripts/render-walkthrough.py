"""Render the captured checkout walkthrough with a Portuguese caption track."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

chapters = [
    ("01-catalog", 14, "E-commerce + Fraud Engine\nDemonstração local com dados sintéticos"),
    ("01-catalog", 19, "1 · Catálogo\nO comprador navega como visitante e adiciona um produto ao carrinho."),
    ("02-checkout", 23, "2 · Checkout\nA loja usa estoque e preços persistidos e simula o pagamento."),
    ("03-pending-review", 22, "3 · Pedido em revisão\nA quinta compra do mesmo visitante aciona a regra de velocity."),
    ("04-analyst-review", 24, "4 · Mesa de revisão\nO analista assume o caso e registra a justificativa."),
    ("05-review-decision", 20, "5 · Aprovação versionada\nO Fraud Engine envia a decisão à loja, que reconcilia o pagamento."),
    ("06-order-confirmed", 21, "6 · Pedido confirmado\nO mesmo pedido aparece como pago no navegador do comprador."),
    ("07-isolated-404", 22, "7 · Sessão isolada\nAo abrir a mesma URL, outro contexto de navegador recebe 404."),
    ("06-order-confirmed", 15, "Reprodução local\nO showcase inclui disputa de estoque e reentrega após queda do worker."),
]


def timestamp(seconds):
    return f"00:{seconds // 60:02}:{seconds % 60:02},000"


def render(images, output, ffmpeg):
    use_windows = ffmpeg.lower().endswith(".exe") and os.name != "nt"
    windows_temp = "/mnt/c/Users/Public" if use_windows else None
    with tempfile.TemporaryDirectory(prefix="checkout-walkthrough-", dir=windows_temp) as temporary:
        directory = Path(temporary)
        concat = []
        subtitles = []
        seconds = 0
        for index, (image, duration, caption) in enumerate(chapters, 1):
            name = f"frame-{index}.png"
            shutil.copyfile(images / (image + ".png"), directory / name)
            concat.extend((f"file {name}", f"duration {duration}"))
            subtitles.extend((str(index), f"{timestamp(seconds)} --> {timestamp(seconds + duration)}", caption, ""))
            seconds += duration
        concat.append(f"file frame-{len(chapters)}.png")
        (directory / "frames.txt").write_text("\n".join(concat) + "\n", encoding="utf-8")
        (directory / "captions.srt").write_text("\n".join(subtitles) + "\n", encoding="utf-8")
        subprocess.run(
            [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", "frames.txt",
             "-vf", "scale=1152:648,pad=1280:800:64:24:0x101820,fps=25,"
                    "subtitles=captions.srt:force_style='FontName=Arial,FontSize=16,MarginV=14,Outline=1,Shadow=0'",
             "-t", str(seconds), "-c:v", "libx264", "-preset", "fast", "-crf", "19",
             "-pix_fmt", "yuv420p", "-movflags", "+faststart", "showcase.mp4"],
            cwd=directory,
            check=True,
        )
        shutil.copyfile(directory / "showcase.mp4", output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("images", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    render(args.images.resolve(), args.output.resolve(), args.ffmpeg)

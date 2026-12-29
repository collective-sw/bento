# The install window, read by dmgbuild. `defines` comes from disk-image.sh.
import os.path

app = defines["app"]  # noqa: F821
assets = defines["assets"]  # noqa: F821

format = "UDZO"
filesystem = "HFS+"
files = [(app, "Bento.app")]
symlinks = {"Applications": "/Applications"}
icon = os.path.join(app, "Contents", "Resources", "Bento.icns")

# dmgbuild pairs this with background@2x.png. The swallow's path is drawn between the two icons, so
# their places and the picture change together.
background = os.path.join(assets, "background.png")
icon_locations = {"Bento.app": (190, 172), "Applications": (530, 172)}
icon_size = 128
text_size = 13

# The height includes the title bar. It is a little short of the 720 by 480 picture, because Finder
# shows white past the picture's edge.
window_rect = ((240, 160), (720, 500))
default_view = "icon-view"

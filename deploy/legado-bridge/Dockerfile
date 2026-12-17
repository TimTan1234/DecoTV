FROM eclipse-temurin:17-jre
WORKDIR /opt/legado
RUN mkdir data && chown 10001:10001 data
COPY lib/ lib/
COPY classes/ classes/
COPY sources.tsv .
USER 10001:10001
ENTRYPOINT ["java","-Xmx320m","-XX:ActiveProcessorCount=2","-XX:+ExitOnOutOfMemoryError","-Dsun.net.httpserver.maxReqTime=12","-Dsun.net.httpserver.maxRspTime=20","-cp","classes:lib/*","Bridge"]
